//! Runs one request. The rules decide what happens and in which order; this calls the
//! application's functions and keeps the values that only Rust can hold.

use std::{any::Any, panic::AssertUnwindSafe};

use futures_util::{
    FutureExt,
    future::{Either, select},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;

use crate::{
    ApprovalRequest, Capability, ConfigurationError, Context, Decision, Error, Evidence, Outcome,
    Request, Status, Stopped,
    capability::ActionError,
    input::spell,
    memory::{Claim, Saved},
    parade::refused,
    rules::{Kind, Machine},
};

/// The events and replies of `packages/blood/action.blood`.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Event {
    Begin {
        capability: String,
        principal_id: String,
        idempotency_key: String,
        setup: Setup,
        signal: Signal,
    },
    Valid {
        input: String,
        signal: Signal,
    },
    Claimed {
        signal: Signal,
    },
    Conflict,
    Existing,
    GaveUp,
    Answered {
        answer: Answer,
        signal: Signal,
    },
    Executed,
    Recorded,
    Threw {
        known: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    has_policy: bool,
    has_approver: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Signal {
    Live,
    Aborted,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Answer {
    Yes,
    No,
    Other,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Ask {
    Validate,
    Claim { input_fingerprint: String },
    Wait,
    Authorize,
    Policy,
    Approve,
    Execute,
    Record { outcome: RuleOutcome },
    Done,
    Finish { outcome: RuleOutcome },
    Refuse { error: RuleError },
    Nothing,
}

#[derive(Deserialize)]
struct RuleOutcome {
    status: RuleStatus,
    error: Option<RuleError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum RuleStatus {
    Succeeded,
    #[serde(untagged)]
    Stopped(Status),
}

#[derive(Deserialize)]
#[serde(tag = "from", rename_all = "camelCase")]
enum RuleError {
    Thrown,
    Message { message: String },
    Wrapped { message: String },
}

/// What differs between a single action and one in a swarm: who keeps the claim and the outcome,
/// and who is asked for approval.
pub(crate) trait Host: Send + Sync {
    fn has_approver(&self) -> bool;
    fn claim(&self, evidence: Evidence) -> impl Future<Output = Result<Claim, Error>> + Send;
    fn record(&self, outcome: Saved) -> impl Future<Output = Result<(), Error>> + Send;
    fn approve(
        &self,
        request: ApprovalRequest,
    ) -> impl Future<Output = Result<Decision, Error>> + Send;
}

pub(crate) type Caller = oneshot::Sender<Result<Saved, ConfigurationError>>;

pub(crate) async fn run<Input, Output>(
    host: impl Host,
    capability: Capability<Input, Output>,
    request: Request<Input>,
    evidence: Evidence,
    mut caller: Caller,
) where
    Input: Clone + Serialize + Send + Sync,
    Output: Serialize + Send,
{
    let outcome = follow(&host, &capability, &request, evidence, &mut caller).await;
    // Nobody listens any more when the caller has gone. The outcome is recorded either way.
    let _ = caller.send(outcome);
}

async fn follow<Input, Output>(
    host: &impl Host,
    capability: &Capability<Input, Output>,
    request: &Request<Input>,
    evidence: Evidence,
    caller: &mut Caller,
) -> Result<Saved, ConfigurationError>
where
    Input: Clone + Serialize + Send + Sync,
    Output: Serialize + Send,
{
    let mut action = Machine::new(Kind::Action).map_err(refused)?;
    let mut held = Held { result: Value::Null, thrown: String::new(), evidence };
    let mut input = Value::Null;
    let mut existing = None;
    let mut recorded = None;
    let mut began = false;
    let mut event = Event::Begin {
        capability: capability.name.clone(),
        principal_id: request.principal_id.clone(),
        idempotency_key: request.idempotency_key.clone(),
        setup: Setup {
            has_policy: capability.approval.is_some(),
            has_approver: host.has_approver(),
        },
        signal: signal_of(caller),
    };
    loop {
        let ask = match action.step(&event) {
            Ok(ask) => ask,
            Err(error) => {
                // Only a fault in the rules gets here. If the action ran, it may have happened.
                if !began {
                    return Err(refused(error));
                }
                let stopped = Stopped { status: Status::Unknown, message: error.to_string() };
                return Ok(Outcome { result: Err(stopped), evidence: held.evidence });
            }
        };
        let attempt: Result<Event, ActionError> = match ask {
            Ask::Validate => {
                guard(async { Ok(serde_json::to_value(&request.input)?) }).await.map(|value| {
                    input = value;
                    Event::Valid { input: spell(&input), signal: signal_of(caller) }
                })
            }
            Ask::Claim { input_fingerprint } => {
                held.evidence.input_fingerprint = input_fingerprint;
                match host.claim(held.evidence.clone()).await {
                    Ok(Claim::Claimed(execution_id)) => {
                        held.evidence.execution_id = execution_id;
                        Ok(Event::Claimed { signal: signal_of(caller) })
                    }
                    Ok(Claim::Existing(outcome)) => {
                        existing = Some(outcome);
                        Ok(Event::Existing)
                    }
                    Ok(Claim::Conflict(execution_id)) => {
                        held.evidence.execution_id = execution_id;
                        Ok(Event::Conflict)
                    }
                    Err(error) => Err(thrown(error)),
                }
            }
            Ask::Wait => {
                let outcome = existing.as_mut().expect("the rules wait only for a known request");
                let settled = Box::pin(outcome.wait_for(Option::is_some));
                match select(settled, Box::pin(caller.closed())).await {
                    Either::Left((Ok(outcome), _)) => {
                        return Ok(outcome.clone().expect("wait_for returned an outcome"));
                    }
                    _ => Ok(Event::GaveUp),
                }
            }
            Ask::Authorize => guard(async { Ok((capability.authorize)(request.clone()).await) })
                .await
                .map(|yes| answered(yes, caller)),
            Ask::Policy => {
                let policy = capability.approval.as_ref().expect("the rules know of no policy");
                guard(async { Ok(policy(request)) }).await.map(|yes| answered(yes, caller))
            }
            Ask::Approve => {
                let asked = ApprovalRequest {
                    capability: capability.name.clone(),
                    principal_id: request.principal_id.clone(),
                    input: input.clone(),
                    idempotency_key: request.idempotency_key.clone(),
                    approval_id: None,
                };
                guard(async { host.approve(asked).await.map_err(thrown) }).await.map(|decision| {
                    let answer = match decision {
                        Decision::Approved => Answer::Yes,
                        Decision::Rejected => Answer::No,
                        Decision::Pending | Decision::PendingFor(_) => Answer::Other,
                    };
                    Event::Answered { answer, signal: signal_of(caller) }
                })
            }
            Ask::Execute => {
                began = true;
                let context = Context {
                    principal_id: request.principal_id.clone(),
                    idempotency_key: request.idempotency_key.clone(),
                };
                let output = guard(async {
                    let output = (capability.execute)(request.input.clone(), context).await?;
                    Ok(serde_json::to_value(output)?)
                });
                output.await.map(|output| {
                    held.result = output;
                    Event::Executed
                })
            }
            Ask::Record { outcome } => {
                let outcome = held.outcome(outcome);
                let saved = host.record(outcome.clone()).await;
                saved.map_err(thrown).map(|()| {
                    recorded = Some(outcome);
                    Event::Recorded
                })
            }
            Ask::Done => return Ok(recorded.expect("the rules are done only once it is recorded")),
            Ask::Finish { outcome } => return Ok(held.outcome(outcome)),
            Ask::Refuse { error } => return Err(refused(held.message(error))),
            Ask::Nothing => return Err(refused("Parade's rules did not expect the last event.")),
        };
        event = attempt.unwrap_or_else(|error| {
            held.thrown = error.message;
            Event::Threw { known: error.known }
        });
    }
}

/// What the rules refer to but never see.
struct Held {
    result: Value,
    thrown: String,
    evidence: Evidence,
}

impl Held {
    fn outcome(&self, RuleOutcome { status, error }: RuleOutcome) -> Saved {
        let result = match status {
            RuleStatus::Succeeded => Ok(self.result.clone()),
            RuleStatus::Stopped(status) => {
                Err(Stopped { status, message: self.message(error.unwrap_or(RuleError::Thrown)) })
            }
        };
        Outcome { result, evidence: self.evidence.clone() }
    }

    fn message(&self, error: RuleError) -> String {
        match error {
            RuleError::Thrown => self.thrown.clone(),
            RuleError::Message { message } => message,
            RuleError::Wrapped { message } => format!("{message} {}", self.thrown),
        }
    }
}

fn signal_of(caller: &Caller) -> Signal {
    if caller.is_closed() { Signal::Aborted } else { Signal::Live }
}

fn answered(yes: bool, caller: &Caller) -> Event {
    let answer = if yes { Answer::Yes } else { Answer::No };
    Event::Answered { answer, signal: signal_of(caller) }
}

pub(crate) fn thrown(error: impl std::fmt::Display) -> ActionError {
    ActionError { message: error.to_string(), known: false }
}

/// Runs the application's code. A panic in it is an error like any other.
pub(crate) async fn guard<Value>(
    work: impl Future<Output = Result<Value, ActionError>>,
) -> Result<Value, ActionError> {
    AssertUnwindSafe(work)
        .catch_unwind()
        .await
        .unwrap_or_else(|panic| Err(thrown(text_of(&*panic))))
}

fn text_of(panic: &(dyn Any + Send)) -> String {
    let text = panic.downcast_ref::<&str>().map(ToString::to_string);
    text.or_else(|| panic.downcast_ref::<String>().cloned()).unwrap_or_else(|| "panicked".into())
}
