//! Runs a capability for an agent, with its claim and outcome kept in the task's stream, so that
//! an action in a swarm passes the same checks in the same order as a single one.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::future::BoxFuture;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use super::{
    agent::Failure,
    millis_since_1970,
    protocol::{AttemptEvent, Json, Recovers, SavedOutcome, SavedStatus},
    worker::Message,
};
use crate::{
    ApprovalRequest, Capability, Context, Decision, Error, Evidence, Request,
    capability::Recovery,
    execute::{Caller, Host, guard, run},
    input::fingerprint,
    memory::{Claim, Saved},
    parade::Approve,
    rules::lock,
};

const DAY: Duration = Duration::from_secs(86_400);

/// A capability of any type.
pub(super) trait Act: Send + Sync {
    fn execute(
        &self,
        input: Value,
        evidence: Evidence,
        host: Execution,
        caller: Caller,
    ) -> Result<BoxFuture<'static, ()>, Failure>;
    fn recover(&self, input: Value, context: Context) -> BoxFuture<'static, AttemptEvent>;
}

impl<Input, Output> Capability<Input, Output> {
    pub(super) fn recovers(&self) -> Recovers {
        match *self.recovery {
            Recovery::None => Recovers::None,
            Recovery::Repeat => Recovers::Repeat,
            Recovery::Ask(_) => Recovers::Ask,
        }
    }
}

impl<Input, Output> Act for Capability<Input, Output>
where
    Input: Clone + Serialize + DeserializeOwned + Send + Sync + 'static,
    Output: Serialize + Send + 'static,
{
    fn execute(
        &self,
        input: Value,
        mut evidence: Evidence,
        host: Execution,
        caller: Caller,
    ) -> Result<BoxFuture<'static, ()>, Failure> {
        let input = serde_json::from_value(input).map_err(Failure::of)?;
        evidence.capability.clone_from(&self.name);
        let request = Request {
            input,
            principal_id: evidence.principal_id.clone(),
            idempotency_key: evidence.idempotency_key.clone(),
        };
        Ok(Box::pin(run(host, self.clone(), request, evidence, caller)))
    }

    /// No answer is not a "no". The rules ask again or leave it unknown.
    fn recover(&self, input: Value, context: Context) -> BoxFuture<'static, AttemptEvent> {
        let (name, recovery) = (self.name.clone(), self.recovery.clone());
        Box::pin(async move {
            let Recovery::Ask(recover) = &*recovery else { return AttemptEvent::NotFound };
            let found = guard(async {
                let typed: Input = serde_json::from_value(input)?;
                let input_fingerprint = fingerprint(&name, &serde_json::to_value(&typed)?)
                    .map_err(crate::execute::thrown)?;
                let output = recover(typed, context).await.map_err(crate::execute::thrown)?;
                Ok(output.map(|output| AttemptEvent::Found {
                    input_fingerprint,
                    json: Json::of(serde_json::to_value(output)),
                }))
            });
            found.await.ok().flatten().unwrap_or(AttemptEvent::NotFound)
        })
    }
}

/// How the rules answer an execution.
pub(super) enum Reply {
    Claimed(String),
    Ask(String),
    Decided(bool),
    Recorded,
    Failed(Failure),
}

/// One execution's side of the conversation with the rules.
pub(super) struct Execution {
    pub claim: String,
    pub tell: mpsc::UnboundedSender<Message>,
    pub approve: Option<Arc<Approve>>,
    pub input_fingerprint: Mutex<String>,
}

impl Execution {
    async fn ask(&self, event: AttemptEvent) -> Result<Reply, Error> {
        let (reply, replied) = oneshot::channel();
        let claim = self.claim.clone();
        let _ = self.tell.send(Message::Execution { claim, event, reply });
        match replied.await {
            Ok(Reply::Failed(error)) => Err(error.message.into()),
            Ok(reply) => Ok(reply),
            Err(_) => Err("The attempt has ended.".into()),
        }
    }

    async fn ask_to_claim(&self) -> Result<String, Error> {
        let input_fingerprint = lock(&self.input_fingerprint).clone();
        match self.ask(AttemptEvent::Claiming { input_fingerprint }).await? {
            Reply::Claimed(execution_id) => Ok(execution_id),
            _ => Err("Parade's rules gave no answer to a claim.".into()),
        }
    }
}

impl Host for Execution {
    fn has_approver(&self) -> bool {
        self.approve.is_some()
    }

    async fn claim(&self, evidence: Evidence) -> Result<Claim, Error> {
        *lock(&self.input_fingerprint) = evidence.input_fingerprint;
        Ok(Claim::Claimed(self.ask_to_claim().await?))
    }

    async fn record(&self, outcome: Saved) -> Result<(), Error> {
        let (status, result, error) = match outcome.result {
            Ok(result) => (SavedStatus::Succeeded, result, None),
            Err(stopped) => {
                let error = Failure::of(stopped.message);
                (SavedStatus::Stopped(stopped.status), Value::Null, Some(error))
            }
        };
        let outcome = SavedOutcome { status, result, error, evidence: outcome.evidence };
        self.ask(AttemptEvent::Recording { outcome }).await.map(drop)
    }

    async fn approve(&self, mut request: ApprovalRequest) -> Result<Decision, Error> {
        let approval_id = match self.ask(AttemptEvent::Approving).await? {
            Reply::Decided(true) => return Ok(Decision::Approved),
            Reply::Ask(approval_id) => approval_id,
            _ => return Ok(Decision::Rejected),
        };
        request.approval_id = Some(approval_id);
        let decision = self.approve.as_ref().expect("the rules know of no approver")(request);
        let patience = match decision.await? {
            // The stream says that nothing has run, which is about to change.
            Decision::Approved => return self.ask_to_claim().await.map(|_| Decision::Approved),
            Decision::Rejected => return Ok(Decision::Rejected),
            Decision::Pending => DAY,
            Decision::PendingFor(patience) => patience,
        };
        // The task gives up its worker here, which ends this execution. Whoever takes the task
        // next runs the action again.
        let expires_at = millis_since_1970() + patience.as_secs_f64() * 1000.0;
        self.ask(AttemptEvent::Pending { expires_at }).await.map(|_| Decision::Rejected)
    }
}
