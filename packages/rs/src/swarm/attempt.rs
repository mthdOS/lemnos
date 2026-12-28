//! What only Rust can do for one attempt at a task: run the agent and its capabilities, and stop
//! them at the time limit.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    sync::{mpsc, oneshot},
    task::AbortHandle,
    time::sleep,
};

use super::{
    action::{Act, Execution, Reply},
    agent::{Answer, Failure, Task},
    protocol::{AttemptAsk, AttemptEvent},
    worker::{Agents, Message},
};
use crate::{
    ConfigurationError, Context, Evidence, Streams,
    execute::{guard, thrown},
    memory::Saved,
    parade::Approve,
};

/// What every attempt of one worker shares.
pub(super) struct Shared {
    pub streams: Streams,
    pub agents: Agents,
    pub approve: Option<Arc<Approve>>,
    pub step_timeout: Duration,
    pub on_error: Arc<dyn Fn(Failure) + Send + Sync>,
    pub tell: mpsc::UnboundedSender<Message>,
}

#[derive(Default)]
pub(super) struct Attempt {
    principal_id: String,
    agent: Option<AbortHandle>,
    limit: Option<AbortHandle>,
    /// The agent's call that has not been answered, and what it needs.
    pub answer: Option<oneshot::Sender<Answer>>,
    pub capability: Option<Arc<dyn Act>>,
    pub thrown: Option<Failure>,
    /// What the execution asked last, if it has not been answered.
    pub reply: Option<oneshot::Sender<Reply>>,
    execution: Option<Running>,
}

/// An execution notices that nobody waits for it once `aborted` is dropped.
struct Running {
    task: AbortHandle,
    aborted: Option<oneshot::Sender<()>>,
    is_asking: bool,
}

impl Attempt {
    /// Returns whether the attempt is over.
    pub fn perform(&mut self, claim: &str, ask: AttemptAsk, shared: &Shared) -> bool {
        let tell = Teller { claim: claim.into(), tell: shared.tell.clone() };
        match ask {
            AttemptAsk::Log { reason, stream, offset, line } => {
                let streams = shared.streams.clone();
                tokio::spawn(async move {
                    // Writes a line, then reads everything up to and including it.
                    let read = async {
                        streams.append(&stream, vec![line]).await?;
                        streams.read(&stream, offset.as_deref()).await
                    };
                    tell.event(match read.await {
                        Ok(batch) => {
                            let (lines, offset) = (batch.events, batch.offset);
                            AttemptEvent::Logged { reason, lines, offset }
                        }
                        Err(error) => AttemptEvent::NotLogged { reason, error: Failure::of(error) },
                    });
                });
            }
            AttemptAsk::Sleep { wake, ms } => {
                tokio::spawn(async move {
                    sleep(Duration::from_secs_f64(ms / 1000.0)).await;
                    tell.event(AttemptEvent::Woke { wake });
                });
            }
            AttemptAsk::Run { run, task, principal_id, agent, input } => {
                self.principal_id.clone_from(&principal_id);
                self.start_limit(tell.clone(), shared.step_timeout);
                let task = Task {
                    id: task,
                    run_id: run,
                    principal_id,
                    claim: claim.into(),
                    tell: shared.tell.clone(),
                };
                let start = shared.agents[&agent].clone();
                let running = tokio::spawn(async move {
                    let output = guard(async {
                        match start(input, task) {
                            Ok(running) => Ok(Ok(running.await.map_err(thrown)?)),
                            Err(refused) => Ok(Err(refused)),
                        }
                    });
                    tell.event(match output.await {
                        Ok(Ok(json)) => AttemptEvent::Returned { json },
                        Ok(Err(error)) => AttemptEvent::Crashed { error, is_final: true },
                        Err(error) => {
                            let error = Failure::of(error.message);
                            AttemptEvent::Crashed { error, is_final: false }
                        }
                    });
                });
                self.agent = Some(running.abort_handle());
            }
            AttemptAsk::Work => self.answer(Answer::Work, tell, shared),
            AttemptAsk::Answer { result, error } => {
                let answer = error.map_or(Answer::Saved(result), Answer::Failed);
                self.answer(answer, tell, shared);
            }
            AttemptAsk::Rethrow => {
                let thrown = self.thrown.take().unwrap_or_else(|| Failure::of("The step failed."));
                self.answer(Answer::Failed(thrown), tell, shared);
            }
            AttemptAsk::Execute { input, idempotency_key } => {
                self.start_limit(tell.clone(), shared.step_timeout);
                self.execute(input, idempotency_key, tell, shared);
            }
            AttemptAsk::Recover { input, idempotency_key } => {
                self.start_limit(tell.clone(), shared.step_timeout);
                let context = Context { principal_id: self.principal_id.clone(), idempotency_key };
                if let Some(capability) = &self.capability {
                    let recovered = capability.recover(input, context);
                    tokio::spawn(async move { tell.event(recovered.await) });
                }
            }
            AttemptAsk::Claimed { execution_id } => self.reply(Reply::Claimed(execution_id)),
            AttemptAsk::AskPerson { approval_id } => {
                if let Some(execution) = &mut self.execution {
                    execution.is_asking = true;
                }
                self.reply(Reply::Ask(approval_id));
            }
            AttemptAsk::Decided { approved } => self.reply(Reply::Decided(approved)),
            AttemptAsk::Recorded => self.reply(Reply::Recorded),
            AttemptAsk::StoreFailed { error } => self.reply(Reply::Failed(error)),
            AttemptAsk::Abort => self.abort(),
            AttemptAsk::Report { error } => (shared.on_error)(error),
            AttemptAsk::Forget => {
                self.abort();
                return true;
            }
        }
        false
    }

    /// The application's code has stopped running for now.
    pub fn stop_limit(&mut self) {
        if let Some(limit) = self.limit.take() {
            limit.abort();
        }
    }

    /// An approver has said yes at once, so the action is about to run.
    pub fn stop_asking(&mut self) {
        if let Some(execution) = &mut self.execution {
            execution.is_asking = false;
        }
    }

    fn start_limit(&mut self, tell: Teller, after: Duration) {
        self.stop_limit();
        let limit = tokio::spawn(async move {
            sleep(after).await;
            tell.event(AttemptEvent::TimedOut { ms: after.as_secs_f64() * 1000.0 });
        });
        self.limit = Some(limit.abort_handle());
    }

    fn answer(&mut self, answer: Answer, tell: Teller, shared: &Shared) {
        self.start_limit(tell, shared.step_timeout);
        if let Some(waiting) = self.answer.take() {
            let _ = waiting.send(answer);
        }
    }

    fn reply(&mut self, reply: Reply) {
        if let Some(waiting) = self.reply.take() {
            let _ = waiting.send(reply);
        }
    }

    fn execute(
        &mut self,
        input: serde_json::Value,
        idempotency_key: String,
        tell: Teller,
        shared: &Shared,
    ) {
        let Some(capability) = &self.capability else { return };
        let (caller, mut outcome) = oneshot::channel::<Result<Saved, ConfigurationError>>();
        let (aborted, mut is_aborted) = oneshot::channel::<()>();
        let evidence = Evidence {
            principal_id: self.principal_id.clone(),
            idempotency_key,
            ..Evidence::default()
        };
        let host = Execution {
            claim: tell.claim.clone(),
            tell: tell.tell.clone(),
            approve: shared.approve.clone(),
            input_fingerprint: Mutex::default(),
        };
        let work = match capability.execute(input, evidence, host, caller) {
            Ok(work) => work,
            Err(error) => return tell.event(AttemptEvent::Refused { error }),
        };
        let task = tokio::spawn(async move {
            let ended = async {
                tokio::select! {
                    outcome = &mut outcome => return outcome.ok(),
                    _ = &mut is_aborted => outcome.close(),
                }
                None
            };
            let ((), ended) = futures_util::future::join(work, ended).await;
            tell.event(match ended {
                Some(Err(error)) => AttemptEvent::Threw { error: Failure::of(error) },
                _ => AttemptEvent::Executed,
            });
        });
        self.execution =
            Some(Running { task: task.abort_handle(), aborted: Some(aborted), is_asking: false });
    }

    /// Stops the agent. An action on its way still ends and is recorded, unless it only waits
    /// for a person.
    pub fn abort(&mut self) {
        self.stop_limit();
        if let Some(agent) = self.agent.take() {
            agent.abort();
        }
        if let Some(execution) = &mut self.execution {
            execution.aborted = None;
            if execution.is_asking {
                execution.task.abort();
            }
        }
    }
}

/// Sends events of one attempt to the worker.
#[derive(Clone)]
struct Teller {
    claim: String,
    tell: mpsc::UnboundedSender<Message>,
}

impl Teller {
    fn event(&self, event: AttemptEvent) {
        let _ = self.tell.send(Message::Attempt { claim: self.claim.clone(), event });
    }
}

pub(super) type Attempts = HashMap<String, Attempt>;
