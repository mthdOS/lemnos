use std::{error, fmt, sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use super::{
    action::Act,
    limits::{Limits, Use, checked_places, places_for},
    millis_since_1970,
    protocol::{AttemptEvent, Call, Child, Json, SavedOutcome, SavedStatus, Settled},
    worker::Message,
};
use crate::{Capability, Error, Outcome, Status, Stopped};

/// An error in the form that a stream can hold.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failure {
    pub name: String,
    pub message: String,
}

impl Failure {
    pub(super) fn of(error: impl fmt::Display) -> Self {
        Self { name: "Error".into(), message: error.to_string() }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.name, self.message)
    }
}

impl error::Error for Failure {}

/// Says that the work of a [`Task::step`] cannot be done yet, for example because a model is too
/// busy. The task then waits without a worker for at least `after`, and the step runs again. That
/// is not a failure, and costs nothing.
///
/// Once the step has been put off for `for_at_most`, it fails with `cause`.
#[derive(Debug)]
#[non_exhaustive]
pub struct TryLater {
    pub cause: Error,
    pub after: Duration,
    /// One hour unless given.
    pub for_at_most: Duration,
}

impl TryLater {
    pub fn new(cause: impl Into<Error>, after: Duration) -> Self {
        Self { cause: cause.into(), after, for_at_most: Duration::from_secs(3600) }
    }

    pub fn for_at_most(mut self, limit: Duration) -> Self {
        self.for_at_most = limit;
        self
    }
}

impl fmt::Display for TryLater {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "The step cannot be done yet: {}", self.cause)
    }
}

impl error::Error for TryLater {}

/// What became of a step's work that returned an error.
fn unfinished(error: Error) -> AttemptEvent {
    match error.downcast::<TryLater>() {
        Ok(later) => AttemptEvent::Postponed {
            after_ms: later.after.as_secs_f64() * 1000.0,
            for_at_most_ms: later.for_at_most.as_secs_f64() * 1000.0,
            now: millis_since_1970(),
            error: Failure::of(later.cause),
        },
        Err(error) => AttemptEvent::Threw { error: Failure::of(error) },
    }
}

pub(super) type Start =
    dyn Fn(Value, Task) -> Result<BoxFuture<'static, Result<Json, Error>>, Failure> + Send + Sync;

/// A role that a swarm's workers can take on: the code that does one task. It holds no state
/// between tasks.
pub struct Agent<Input, Output> {
    pub(super) name: String,
    pub(super) start: Arc<Start>,
    pub(super) needs: Option<Arc<Needs<Input>>>,
    types: std::marker::PhantomData<fn(Input) -> Output>,
}

type Needs<Input> = dyn Fn(&Input) -> Vec<String> + Send + Sync;

impl<Input, Output> Clone for Agent<Input, Output> {
    fn clone(&self) -> Self {
        Self {
            name: self.name.clone(),
            start: self.start.clone(),
            needs: self.needs.clone(),
            types: self.types,
        }
    }
}

impl<Input, Output> Agent<Input, Output>
where
    Input: DeserializeOwned + 'static,
    Output: Serialize + 'static,
{
    /// `name` must be unique in a swarm.
    ///
    /// If a worker dies, another one calls `run` again, and the steps that were already saved
    /// return their saved result at once. `run` must therefore make the same calls in the same
    /// order each time, and do anything that can differ between attempts (a model call, the
    /// time, a random number) inside [`Task::step`].
    pub fn new<F, Answer>(name: impl Into<String>, run: F) -> Self
    where
        F: Fn(Input, Task) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = Result<Output, Error>> + Send + 'static,
    {
        let name = name.into();
        let label = name.clone();
        let start = move |input: Value, task: Task| {
            let input = serde_json::from_value(input).map_err(|error| {
                Failure::of(format!("Invalid input for agent \"{label}\": {error}"))
            })?;
            let running = run(input, task);
            let output: BoxFuture<'static, _> =
                Box::pin(async move { Ok(Json::of(serde_json::to_value(running.await?))) });
            Ok(output)
        };
        Self { name, start: Arc::new(start), needs: None, types: std::marker::PhantomData }
    }

    /// Says which places of the swarm's limits a task must have before it starts. Each is the
    /// name of a limit, or that name and a key, such as `file:src/a.rs`, and then each key has
    /// places of its own.
    ///
    /// The task keeps them until it settles, also while it waits. `needs` is called once, where
    /// the task is created.
    pub fn needs(mut self, needs: impl Fn(&Input) -> Vec<String> + Send + Sync + 'static) -> Self {
        self.needs = Some(Arc::new(needs));
        self
    }
}

/// How the rules answer an agent.
pub(super) enum Answer {
    /// Do the work of the step now.
    Work,
    Saved(Value),
    Failed(Failure),
}

/// What [`Task::step_with`] can say about a step.
#[derive(Clone, Debug)]
pub struct StepOptions {
    /// Taken from the run's budget before each attempt. 1 by default.
    pub cost: f64,
    /// The work starts once it has a place at each of these limits of the swarm. Each is the name
    /// of a limit for calls, or that name and a key, such as `models:small`.
    pub needs: Vec<String>,
}

impl Default for StepOptions {
    fn default() -> Self {
        Self { cost: 1.0, needs: Vec::new() }
    }
}

/// What an agent works through. Every call is a step that is saved when it finishes. Steps run
/// one at a time, and results are saved as JSON.
///
/// When the attempt at the task ends early, the agent is dropped at its next `await`.
#[derive(Clone)]
#[non_exhaustive]
pub struct Task {
    pub id: String,
    pub run_id: String,
    pub principal_id: String,
    pub(super) claim: String,
    pub(super) limits: Limits,
    pub(super) tell: mpsc::UnboundedSender<Message>,
}

impl Task {
    /// Does some work and saves its result. The work can run more than once if a worker dies
    /// halfway, so put side effects in [`act`](Self::act). Costs 1 of the run's budget.
    ///
    /// Work that cannot be done yet can return [`TryLater`].
    pub async fn step<Output, Answer>(
        &self,
        name: &str,
        work: impl FnOnce() -> Answer,
    ) -> Result<Output, Failure>
    where
        Output: Serialize + DeserializeOwned,
        Answer: Future<Output = Result<Output, Error>>,
    {
        self.step_with(name, StepOptions::default(), work).await
    }

    /// The same, for a step that costs more or less. The cost is taken before each attempt.
    pub async fn step_with_cost<Output, Answer>(
        &self,
        name: &str,
        cost: f64,
        work: impl FnOnce() -> Answer,
    ) -> Result<Output, Failure>
    where
        Output: Serialize + DeserializeOwned,
        Answer: Future<Output = Result<Output, Error>>,
    {
        self.step_with(name, StepOptions { cost, ..StepOptions::default() }, work).await
    }

    /// The same, for a step with a cost of its own or one that needs shared limits.
    pub async fn step_with<Output, Answer>(
        &self,
        name: &str,
        StepOptions { cost, needs }: StepOptions,
        work: impl FnOnce() -> Answer,
    ) -> Result<Output, Failure>
    where
        Output: Serialize + DeserializeOwned,
        Answer: Future<Output = Result<Output, Error>>,
    {
        if !(cost >= 0.0 && cost.is_finite()) {
            return Err(Failure::of("The cost of a step must be a number of at least 0."));
        }
        let needs = checked_places(&format!("Step \"{name}\""), needs, &self.limits, Use::Step)
            .map_err(Failure::of)?;
        let call = AttemptEvent::Called { call: Call::Step { name: name.into(), cost, needs } };
        let saved = match self.ask(call, None).await {
            self::Answer::Work => {
                let event = match work().await {
                    Ok(output) => {
                        AttemptEvent::Worked { json: Json::of(serde_json::to_value(output)) }
                    }
                    Err(error) => unfinished(error),
                };
                self.ask(event, None).await
            }
            saved => saved,
        };
        read(saved)
    }

    /// Runs a capability as the run's principal. Its idempotency key stays the same across
    /// attempts, and its input is the one recorded first. Costs 1.
    pub async fn act<Input, Output>(
        &self,
        capability: &Capability<Input, Output>,
        input: Input,
    ) -> Result<Outcome<Output>, Failure>
    where
        Input: Clone + Serialize + DeserializeOwned + Send + Sync + 'static,
        Output: Serialize + DeserializeOwned + Send + 'static,
    {
        let (input, problem) = match serde_json::to_value(input) {
            Ok(input) => (input, None),
            Err(error) => (Value::Null, Some(error.to_string())),
        };
        let name = capability.name.clone();
        let call = Call::Act { name, recovery: capability.recovers(), input, problem };
        let capability: Arc<dyn Act> = Arc::new(capability.clone());
        let saved: SavedOutcome =
            read(self.ask(AttemptEvent::Called { call }, Some(capability)).await)?;
        let result = match saved.status {
            SavedStatus::Succeeded => {
                serde_json::from_value(saved.result).map_err(|error| Stopped {
                    status: Status::Unknown,
                    message: format!("The action ran, but its result cannot be read: {error}"),
                })
            }
            SavedStatus::Stopped(status) => {
                let message = saved.error.map(|error| error.message).unwrap_or_default();
                Err(Stopped { status, message })
            }
        };
        Ok(Outcome { result, evidence: saved.evidence })
    }

    /// Gives each input to an agent as a task of its own, and returns how they ended in the same
    /// order. This worker is free for other tasks in the meantime. Costs 1 per input.
    pub async fn delegate<Input, Output>(
        &self,
        agent: &Agent<Input, Output>,
        inputs: impl IntoIterator<Item = Input>,
    ) -> Result<Vec<Result<Output, Failure>>, Failure>
    where
        Input: Serialize,
        Output: DeserializeOwned,
    {
        let mut problem = None;
        let mut children = Vec::new();
        for input in inputs {
            let needs = places_for(agent, &input, &self.limits).map_err(Failure::of)?;
            let input = serde_json::to_value(input).unwrap_or_else(|error| {
                problem = Some(error.to_string());
                Value::Null
            });
            children.push(Child { agent: agent.name.clone(), input, needs });
        }
        let call = Call::Delegate { agent: agent.name.clone(), children, problem };
        let settled: Vec<Settled> = read(self.ask(AttemptEvent::Called { call }, None).await)?;
        Ok(settled.into_iter().map(load).collect())
    }

    /// Never returns once the attempt has ended, so the agent stops where it is.
    async fn ask(&self, event: AttemptEvent, capability: Option<Arc<dyn Act>>) -> Answer {
        let (answer, answered) = oneshot::channel();
        let claim = self.claim.clone();
        let _ = self.tell.send(Message::Agent { claim, event, capability, answer });
        match answered.await {
            Ok(answer) => answer,
            Err(_) => std::future::pending().await,
        }
    }
}

fn read<Output: DeserializeOwned>(answer: Answer) -> Result<Output, Failure> {
    match answer {
        Answer::Saved(value) => serde_json::from_value(value)
            .map_err(|error| Failure::of(format!("The saved result cannot be read: {error}"))),
        Answer::Failed(error) => Err(error),
        Answer::Work => Err(Failure::of("Parade's rules asked for the same work twice.")),
    }
}

pub(super) fn load<Output: DeserializeOwned>(settled: Settled) -> Result<Output, Failure> {
    match settled {
        Settled::Succeeded { result } => read(Answer::Saved(result)),
        Settled::Failed { error } => Err(error),
    }
}
