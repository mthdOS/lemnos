//! Runs agents as many small tasks that any number of worker processes share. All state lives in
//! streams, so a worker can die at any point and another one continues from the last saved step.

pub(crate) mod action;
pub(crate) mod agent;
pub(crate) mod attempt;
pub(crate) mod limits;
pub(crate) mod protocol;
pub(crate) mod worker;

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{
    ApprovalRequest, ConfigurationError, Decision, Error, Streams,
    input::fingerprint,
    parade::{Approve, refused},
    rules::{Kind, Machine},
};
use agent::{Agent, Failure, Start, load};
use attempt::Shared;
use limits::{Limits, changed, checked, declare, places_for};
use protocol::{Child, Limit, Settled};
use worker::{Agents, Worker, WorkerOptions, start_worker};

/// The list of runs, which tells workers what to follow.
const RUNS_STREAM: &str = "runs";
/// Who has which place of the shared limits, for all runs.
const LIMITS_STREAM: &str = "limits";

fn stream_of(run: &str) -> String {
    format!("run-{run}")
}

fn millis_since_1970() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0
}

/// Starts runs, works on them, and answers their approvals. TypeScript and Rust programs can
/// share one swarm.
#[derive(Clone)]
pub struct Swarm {
    streams: Streams,
    agents: Agents,
    limits: Limits,
    approve: Option<Arc<Approve>>,
}

pub struct SwarmBuilder {
    streams: Streams,
    agents: Vec<(String, Arc<Start>)>,
    limits: Vec<Limit>,
    approve: Option<Arc<Approve>>,
}

impl SwarmBuilder {
    /// Adds an agent that this process knows. Its workers take only tasks of such agents.
    pub fn agent<Input, Output>(mut self, agent: &Agent<Input, Output>) -> Self {
        self.agents.push((agent.name.clone(), agent.start.clone()));
        self
    }

    /// Lets at most this many tasks have a place of the limit at once, over all runs and workers.
    /// [`Agent::needs`] says what a task takes. Tasks take the limits in the order in which they
    /// are given here. The number that is used first counts for every worker.
    pub fn limit(mut self, name: impl Into<String>, places: u64) -> Self {
        self.limits.push(Limit { name: name.into(), tasks: Some(places), ..Limit::default() });
        self
    }

    /// Lets at most this many steps that need the limit run at once, over all runs and workers.
    /// [`StepOptions`](agent::StepOptions) says what a step needs.
    pub fn call_limit(mut self, name: impl Into<String>, calls: u64) -> Self {
        self.limit_for_calls(name.into()).calls = Some(calls);
        self
    }

    /// Lets at most this many steps that need the limit start in a second, spread evenly. The
    /// same limit can have a [`call_limit`](Self::call_limit) too.
    pub fn calls_per_second(mut self, name: impl Into<String>, calls: f64) -> Self {
        self.limit_for_calls(name.into()).per_second = Some(calls);
        self
    }

    fn limit_for_calls(&mut self, name: String) -> &mut Limit {
        let is_same = |limit: &Limit| limit.name == name && limit.tasks.is_none();
        let at = self.limits.iter().position(is_same).unwrap_or_else(|| {
            self.limits.push(Limit { name, ..Limit::default() });
            self.limits.len() - 1
        });
        &mut self.limits[at]
    }

    /// Decides on every action that needs approval, now or later. An error counts as a
    /// rejection. It can be called again with the same approval ID, when a worker dies before
    /// the answer or the wait is saved.
    pub fn approve<F, Answer>(mut self, approve: F) -> Self
    where
        F: Fn(ApprovalRequest) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = Result<Decision, Error>> + Send + 'static,
    {
        self.approve = Some(Arc::new(move |request| Box::pin(approve(request))));
        self
    }

    pub fn build(self) -> Result<Swarm, ConfigurationError> {
        let count = self.agents.len();
        let agents: HashMap<_, _> = self.agents.into_iter().collect();
        if agents.len() != count || agents.keys().any(|name| name.trim().is_empty()) {
            return Err(refused("The agents of a swarm must have different, non-empty names."));
        }
        let limits = checked(self.limits)?;
        Ok(Swarm { streams: self.streams, agents: Arc::new(agents), limits, approve: self.approve })
    }
}

/// One request to start a run.
#[derive(Clone, Debug)]
pub struct RunRequest<Input> {
    /// Names the run and is part of every action's idempotency key. Starting the same run twice
    /// starts it once.
    pub run_id: String,
    pub input: Input,
    /// On whose behalf the run acts. Every capability authorizes against it.
    pub principal_id: String,
    /// The most that the whole run may spend. A step costs 1 unless it says otherwise.
    pub budget: f64,
}

/// A run that has started.
pub struct Run<Output> {
    streams: Streams,
    id: String,
    output: std::marker::PhantomData<fn() -> Output>,
}

/// How a run ended.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct RunOutcome<Output> {
    pub result: Result<Output, Failure>,
    pub spent: f64,
    /// Idempotency keys of actions that may or may not have happened. Someone has to check
    /// these, however the run itself ended.
    pub unknown_actions: Vec<String>,
}

/// A person's answer to an approval.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Approved {
    Yes,
    No,
}

impl Swarm {
    pub fn builder(streams: impl Into<Streams>) -> SwarmBuilder {
        SwarmBuilder {
            streams: streams.into(),
            agents: Vec::new(),
            limits: Vec::new(),
            approve: None,
        }
    }

    /// Records the run. Any worker on the same streams can then pick it up.
    pub async fn start<Input: Serialize, Output>(
        &self,
        agent: &Agent<Input, Output>,
        request: RunRequest<Input>,
    ) -> Result<Run<Output>, Error> {
        let RunRequest { run_id, input, principal_id, budget } = request;
        let is_plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        if !(1..=100).contains(&run_id.len()) || !run_id.chars().all(is_plain) {
            return Err(refused("run_id must be 1 to 100 letters, digits, - or _.").into());
        }
        if principal_id.trim().is_empty() {
            return Err(refused("principal_id must not be empty.").into());
        }
        if !(budget > 0.0 && budget.is_finite()) {
            return Err(refused("budget must be a number greater than 0.").into());
        }
        let needs = places_for(agent, &input, &self.limits)?;
        let mut lines = Vec::new();
        if !needs.is_empty() {
            // Workers wait for a limit that they do not know.
            self.streams.append(LIMITS_STREAM, vec![declare(&self.limits)]).await?;
        }
        if !self.limits.is_empty() {
            // Keeps workers away whose version would ignore what a task needs, or create tasks
            // without.
            lines.push(json!({ "type": "uses-limits", "op": uuid::Uuid::new_v4().to_string() }));
        }
        let input = serde_json::to_value(input)?;
        let start = json!({
            "type": "start",
            "op": uuid::Uuid::new_v4().to_string(),
            "principalId": principal_id,
            "budget": budget,
            "task": Child { agent: agent.name.clone(), input, needs },
        });
        lines.push(start.clone());
        let stream = stream_of(&run_id);
        let writer = self.streams.writer(stream);
        let lines = writer.write(lines, None).await?.events;
        let first = lines.iter().find(|line| line["type"] == "start").unwrap_or(&Value::Null);
        if described(first)? != described(&start)? {
            let message = format!("Run \"{run_id}\" was already started with a different request.");
            return Err(message.into());
        }
        let listed = json!({ "type": "started", "run": run_id });
        self.streams.append(RUNS_STREAM, vec![listed]).await?;
        let output = std::marker::PhantomData;
        Ok(Run { streams: self.streams.clone(), id: run_id, output })
    }

    /// Answers an approval that `approve` left pending. The first answer counts, and the one
    /// that is returned is that. Asking again after an error is safe.
    pub async fn decide(&self, approval_id: &str, approved: Approved) -> Result<Approved, Error> {
        // An approval ID is run/task/step/execution.
        let parts: Vec<&str> = approval_id.split('/').collect();
        if parts.len() != 4 || parts.contains(&"") {
            return Err(refused("decide() needs the approval ID that approve was given.").into());
        }
        let stream = stream_of(parts[0]);
        let before = self.approval(&stream, approval_id).await?;
        if !before.has_run {
            return Err(format!("There is no run \"{}\".", parts[0]).into());
        }
        if let Some(approved) = before.answer() {
            return Ok(approved);
        }
        let line = json!({
            "type": "decide",
            "op": uuid::Uuid::new_v4().to_string(),
            "approval": approval_id,
            "approved": approved == Approved::Yes,
            "at": millis_since_1970(),
        });
        self.streams.append(&stream, vec![line]).await?;
        let after = self.approval(&stream, approval_id).await?;
        after.answer().ok_or_else(|| "The answer was not saved.".into())
    }

    async fn approval(&self, stream: &str, approval_id: &str) -> Result<Approval, Error> {
        let lines = self.streams.read(stream, None).await?.events;
        let asked = json!({ "approvalId": approval_id, "lines": lines });
        Ok(Machine::new(Kind::Approval)?.step(&asked)?)
    }

    /// Gives a limit for tasks a new size, for all workers and while they run. Whatever has a
    /// place keeps it, so a lower limit holds once enough tasks have settled.
    pub async fn set_limit(&self, name: &str, places: u64) -> Result<(), Error> {
        self.change(Limit { name: name.into(), tasks: Some(places), ..Limit::default() }).await
    }

    /// The same for a limit for calls: how many at once, and how many may start in a second.
    /// `None` means any number.
    pub async fn set_call_limit(
        &self,
        name: &str,
        calls: Option<u64>,
        per_second: Option<f64>,
    ) -> Result<(), Error> {
        self.change(Limit { name: name.into(), tasks: None, calls, per_second }).await
    }

    async fn change(&self, limit: Limit) -> Result<(), Error> {
        let limits = changed(limit, &self.limits)?;
        let op = uuid::Uuid::new_v4().to_string();
        let change = json!({ "type": "change", "op": op, "limits": *limits });
        // A limit that nobody has used yet could not be changed.
        self.streams.append(LIMITS_STREAM, vec![declare(&self.limits), change]).await?;
        Ok(())
    }

    /// Starts working on tasks in this process. Must be called inside a Tokio runtime.
    pub fn work(&self, options: WorkerOptions) -> Result<Worker, ConfigurationError> {
        let WorkerOptions { concurrency, step_timeout, silent_after, on_error } = options;
        if concurrency == 0 || step_timeout.is_zero() || silent_after < Duration::from_millis(4) {
            return Err(refused("A worker's concurrency and time limits must be more than 0."));
        }
        let (tell, messages) = mpsc::unbounded_channel();
        let shared = Shared {
            streams: self.streams.clone(),
            agents: self.agents.clone(),
            limits: self.limits.clone(),
            approve: self.approve.clone(),
            step_timeout,
            on_error,
            tell,
        };
        start_worker(shared, messages, concurrency, silent_after).map_err(refused)
    }
}

/// What makes two starts the same request.
fn described(start: &Value) -> wasmtime::Result<String> {
    let (principal, budget) = (&start["principalId"], &start["budget"]);
    let input = &start["task"]["input"];
    let agent = start["task"]["agent"].as_str().unwrap_or_default();
    fingerprint(agent, &json!({ "principalId": principal, "budget": budget, "input": input }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approval {
    has_run: bool,
    approved: Option<bool>,
}

impl Approval {
    fn answer(&self) -> Option<Approved> {
        self.approved.map(|yes| if yes { Approved::Yes } else { Approved::No })
    }
}

/// What the rules say once a run has ended.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ended {
    outcome: Settled,
    spent: f64,
    unknown_actions: Vec<String>,
}

impl<Output: DeserializeOwned> Run<Output> {
    /// Waits until the run has ended. Fails when the streams cannot be read for a minute. The
    /// run goes on either way.
    pub async fn outcome(&self) -> Result<RunOutcome<Output>, Error> {
        let mut rules = Machine::new(Kind::Run)?;
        let mut ended: wasmtime::Result<Option<Ended>> = Ok(None);
        let stream = stream_of(&self.id);
        self.streams
            .follow(&stream, |batch| {
                ended = rules.step(&batch.events);
                matches!(ended, Ok(None))
            })
            .await?;
        let Ended { outcome, spent, unknown_actions } =
            ended?.ok_or("The streams ended before the run did.")?;
        Ok(RunOutcome { result: load(outcome), spent, unknown_actions })
    }
}
