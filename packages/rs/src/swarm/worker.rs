use std::{
    collections::HashMap,
    fmt,
    sync::Arc,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, oneshot},
    task::AbortHandle,
    time::{MissedTickBehavior, interval, sleep},
};

use super::{
    RUNS_STREAM,
    action::{Act, Reply},
    agent::{Answer, Failure, Start},
    attempt::{Attempts, Shared},
    millis_since_1970,
    protocol::{AttemptEvent, Setup, WorkerAsk, WorkerEvent},
};
use crate::rules::{Kind, Machine};

pub(super) type Agents = Arc<HashMap<String, Arc<Start>>>;

#[derive(Clone)]
pub struct WorkerOptions {
    /// How many tasks this worker runs at the same time.
    pub concurrency: usize,
    /// A step that takes longer is stopped and tried again.
    pub step_timeout: Duration,
    /// How long a worker may be silent before others take its tasks.
    pub silent_after: Duration,
    /// Told about problems that the worker keeps retrying.
    pub on_error: Arc<dyn Fn(Failure) + Send + Sync>,
}

impl Default for WorkerOptions {
    fn default() -> Self {
        Self {
            concurrency: 10,
            step_timeout: Duration::from_secs(600),
            silent_after: Duration::from_secs(10),
            on_error: Arc::new(|error| eprintln!("parade: {error}")),
        }
    }
}

impl fmt::Debug for WorkerOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkerOptions")
            .field("concurrency", &self.concurrency)
            .field("step_timeout", &self.step_timeout)
            .field("silent_after", &self.silent_after)
            .finish_non_exhaustive()
    }
}

/// A worker in this process. It goes on when this is dropped.
pub struct Worker(mpsc::UnboundedSender<Message>);

impl Worker {
    /// Takes no new tasks and hands the current ones back at their next step, so that other
    /// workers can carry on. Returns when nothing is running any more.
    pub async fn stop(self) {
        let (stopped, has_stopped) = oneshot::channel();
        let _ = self.0.send(Message::Stop(stopped));
        let _ = has_stopped.await;
    }
}

pub(super) enum Message {
    Worker(WorkerEvent),
    Attempt {
        claim: String,
        event: AttemptEvent,
    },
    /// The agent's call, or the end of its work, which it wants an answer to.
    Agent {
        claim: String,
        event: AttemptEvent,
        capability: Option<Arc<dyn Act>>,
        answer: oneshot::Sender<Answer>,
    },
    Execution {
        claim: String,
        event: AttemptEvent,
        reply: oneshot::Sender<Reply>,
    },
    Stop(oneshot::Sender<()>),
}

/// Works on tasks from every open run. The rules decide which tasks to claim and what each
/// attempt does next; this reads and writes streams for them.
struct Host {
    name: String,
    rules: Machine,
    shared: Shared,
    started: Instant,
    attempts: Attempts,
    /// What reads the list of runs, the limits, and each run.
    listing: Option<AbortHandle>,
    limits: Option<AbortHandle>,
    following: HashMap<String, AbortHandle>,
    stopping: Option<oneshot::Sender<()>>,
    has_stopped: bool,
}

pub(super) fn start_worker(
    shared: Shared,
    messages: mpsc::UnboundedReceiver<Message>,
    concurrency: usize,
    silent_after: Duration,
) -> wasmtime::Result<Worker> {
    let setup = Setup {
        worker: uuid::Uuid::new_v4().to_string(),
        agents: shared.agents.keys().cloned().collect(),
        limits: shared.limits.to_vec(),
        concurrency,
        silent_after_ms: silent_after.as_secs_f64() * 1000.0,
        seed: uuid::Uuid::new_v4().as_u64_pair().0,
    };
    let worker = Worker(shared.tell.clone());
    let mut host = Host {
        name: setup.worker.clone(),
        rules: Machine::new(Kind::Worker)?,
        shared,
        started: Instant::now(),
        attempts: HashMap::new(),
        listing: None,
        limits: None,
        following: HashMap::new(),
        stopping: None,
        has_stopped: false,
    };
    host.tell(&WorkerEvent::Begin { setup })?;
    host.listing = Some(host.follow(RUNS_STREAM.into(), |lines| WorkerEvent::Listed { lines }));
    tokio::spawn(async move {
        let on_error = host.shared.on_error.clone();
        if let Err(error) = host.work(messages, silent_after / 4).await {
            // Other workers see that this one is silent, and take its tasks.
            on_error(Failure::of(format!("The worker has stopped: {error}")));
        }
    });
    Ok(worker)
}

impl Host {
    async fn work(
        mut self,
        mut messages: mpsc::UnboundedReceiver<Message>,
        beat: Duration,
    ) -> wasmtime::Result<()> {
        let mut beats = interval(beat);
        beats.set_missed_tick_behavior(MissedTickBehavior::Delay);
        // An action that outlives its attempt still has to be recorded.
        while !self.has_stopped || !self.attempts.is_empty() {
            tokio::select! {
                Some(message) = messages.recv() => self.receive(message)?,
                _ = beats.tick() => self.tell(&WorkerEvent::Tick { now: millis_since_1970() })?,
            }
        }
        Ok(())
    }

    fn receive(&mut self, message: Message) -> wasmtime::Result<()> {
        match message {
            Message::Worker(event) => self.tell(&event),
            Message::Attempt { claim, event } => {
                if let Some(attempt) = self.attempts.get_mut(&claim) {
                    match &event {
                        AttemptEvent::Threw { error } => attempt.thrown = Some(error.clone()),
                        AttemptEvent::Returned { .. }
                        | AttemptEvent::Crashed { .. }
                        | AttemptEvent::Refused { .. } => {}
                        _ => return self.tell(&WorkerEvent::Attempt { claim, event }),
                    }
                    attempt.stop_limit();
                }
                self.tell(&WorkerEvent::Attempt { claim, event })
            }
            Message::Agent { claim, event, capability, answer } => {
                let Some(attempt) = self.attempts.get_mut(&claim) else { return Ok(()) };
                attempt.stop_limit();
                if let AttemptEvent::Threw { error } | AttemptEvent::Postponed { error, .. } =
                    &event
                {
                    attempt.thrown = Some(error.clone());
                }
                attempt.answer = Some(answer);
                if capability.is_some() {
                    attempt.capability = capability;
                }
                self.tell(&WorkerEvent::Attempt { claim, event })
            }
            Message::Execution { claim, event, reply } => {
                let Some(attempt) = self.attempts.get_mut(&claim) else { return Ok(()) };
                attempt.reply = Some(reply);
                if matches!(event, AttemptEvent::Claiming { .. } | AttemptEvent::Approved) {
                    attempt.stop_asking();
                }
                self.tell(&WorkerEvent::Attempt { claim, event })
            }
            Message::Stop(stopped) => {
                self.stopping = Some(stopped);
                self.tell(&WorkerEvent::Stop)
            }
        }
    }

    fn tell(&mut self, event: &WorkerEvent) -> wasmtime::Result<()> {
        for ask in self.rules.step::<Vec<WorkerAsk>>(event)? {
            self.perform(ask);
        }
        Ok(())
    }

    fn perform(&mut self, ask: WorkerAsk) {
        let (streams, tell) = (self.shared.streams.clone(), self.shared.tell.clone());
        let on_error = self.shared.on_error.clone();
        match ask {
            WorkerAsk::Append { stream, line } => {
                tokio::spawn(async move {
                    if let Err(error) = streams.append(&stream, vec![line]).await {
                        on_error(Failure::of(error));
                    }
                });
            }
            WorkerAsk::Write { stream, lines } => {
                tokio::spawn(async move {
                    let error = streams.append(&stream, lines).await.err().map(Failure::of);
                    let _ = tell.send(Message::Worker(WorkerEvent::Wrote { stream, error }));
                });
            }
            WorkerAsk::WriteLimits { stream, mut lines, is_timed } => {
                if is_timed {
                    let at = self.started.elapsed().as_secs_f64() * 1000.0;
                    lines.insert(0, json!({ "type": "time", "worker": self.name, "at": at }));
                }
                self.perform(WorkerAsk::Write { stream, lines });
            }
            WorkerAsk::Follow { run, stream } => {
                let name = run.clone();
                let event = move |lines| WorkerEvent::Followed { run: run.clone(), lines };
                let following = self.follow(stream, event);
                self.following.insert(name, following);
            }
            WorkerAsk::FollowLimits { stream } => {
                self.limits = Some(self.follow(stream, |lines| WorkerEvent::Limited { lines }));
            }
            WorkerAsk::Leave { run } => {
                if let Some(following) = self.following.remove(&run) {
                    following.abort();
                }
            }
            WorkerAsk::Look { worker, stream, offset } => {
                let started = self.started;
                tokio::spawn(async move {
                    let offset = match streams.read(&stream, offset.as_deref()).await {
                        Ok(batch) => Some(batch.offset),
                        Err(error) => {
                            on_error(Failure::of(error));
                            None
                        }
                    };
                    let now = started.elapsed().as_secs_f64() * 1000.0;
                    let _ = tell.send(Message::Worker(WorkerEvent::Seen { worker, offset, now }));
                });
            }
            WorkerAsk::Attempt { claim, ask } => {
                let attempt = self.attempts.entry(claim.clone()).or_default();
                if attempt.perform(&claim, ask, &self.shared) {
                    self.attempts.remove(&claim);
                }
            }
            WorkerAsk::Report { error } => on_error(error),
            WorkerAsk::Stopped => {
                self.has_stopped = true;
                self.stop_reading();
                if let Some(stopped) = self.stopping.take() {
                    let _ = stopped.send(());
                }
            }
        }
    }

    fn follow(
        &self,
        stream: String,
        event: impl Fn(Vec<Value>) -> WorkerEvent + Send + Sync + 'static,
    ) -> AbortHandle {
        let (streams, tell) = (self.shared.streams.clone(), self.shared.tell.clone());
        let on_error = self.shared.on_error.clone();
        let following = tokio::spawn(async move {
            loop {
                // Starting over after an error is safe: lines already applied are ignored.
                let followed = streams.follow(&stream, |batch| {
                    tell.send(Message::Worker(event(batch.events))).is_ok()
                });
                if let Err(error) = followed.await {
                    on_error(Failure::of(error));
                }
                sleep(Duration::from_secs(1)).await;
            }
        });
        following.abort_handle()
    }

    fn stop_reading(&mut self) {
        let following = self.following.drain().map(|(_, following)| following);
        for reading in following.chain(self.listing.take()).chain(self.limits.take()) {
            reading.abort();
        }
    }
}

impl Drop for Host {
    /// If the rules have crashed, nothing would ever answer these.
    fn drop(&mut self) {
        self.stop_reading();
        for attempt in self.attempts.values_mut() {
            attempt.abort();
        }
    }
}
