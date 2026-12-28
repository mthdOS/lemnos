use std::{error, fmt, sync::Arc};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use super::{
    action::Act,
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

pub(super) type Start =
    dyn Fn(Value, Task) -> Result<BoxFuture<'static, Result<Json, Error>>, Failure> + Send + Sync;

/// A role that a swarm's workers can take on: the code that does one task. It holds no state
/// between tasks.
pub struct Agent<Input, Output> {
    pub(super) name: String,
    pub(super) start: Arc<Start>,
    types: std::marker::PhantomData<fn(Input) -> Output>,
}

impl<Input, Output> Clone for Agent<Input, Output> {
    fn clone(&self) -> Self {
        Self { name: self.name.clone(), start: self.start.clone(), types: self.types }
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
        Self { name, start: Arc::new(start), types: std::marker::PhantomData }
    }
}

/// How the rules answer an agent.
pub(super) enum Answer {
    /// Do the work of the step now.
    Work,
    Saved(Value),
    Failed(Failure),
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
    pub(super) tell: mpsc::UnboundedSender<Message>,
}

impl Task {
    /// Does some work and saves its result. The work can run more than once if a worker dies
    /// halfway, so put side effects in [`act`](Self::act). Costs 1 of the run's budget.
    pub async fn step<Output, Answer>(
        &self,
        name: &str,
        work: impl FnOnce() -> Answer,
    ) -> Result<Output, Failure>
    where
        Output: Serialize + DeserializeOwned,
        Answer: Future<Output = Result<Output, Error>>,
    {
        self.step_with_cost(name, 1.0, work).await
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
        if !(cost >= 0.0 && cost.is_finite()) {
            return Err(Failure::of("The cost of a step must be a number of at least 0."));
        }
        let call = AttemptEvent::Called { call: Call::Step { name: name.into(), cost } };
        let saved = match self.ask(call, None).await {
            self::Answer::Work => {
                let event = match work().await {
                    Ok(output) => {
                        AttemptEvent::Worked { json: Json::of(serde_json::to_value(output)) }
                    }
                    Err(error) => AttemptEvent::Threw { error: Failure::of(error) },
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
            let input = serde_json::to_value(input).unwrap_or_else(|error| {
                problem = Some(error.to_string());
                Value::Null
            });
            children.push(Child { agent: agent.name.clone(), input });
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
