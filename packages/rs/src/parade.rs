use std::{sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::oneshot;

use crate::{
    Capability, ConfigurationError, Error, Evidence, Outcome, Request, Status, Stopped, Store,
    execute::{Host, run},
    store::{Claim, Saved},
};

/// A request that waits for a person's approval.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct ApprovalRequest {
    pub capability: String,
    pub principal_id: String,
    pub input: Value,
    pub idempotency_key: String,
    /// Set in a swarm. [`Swarm::decide`](crate::Swarm::decide) needs it to answer later.
    pub approval_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Decision {
    Approved,
    Rejected,
    /// Only in a swarm: the task waits for [`Swarm::decide`](crate::Swarm::decide), and holds no
    /// worker meanwhile. After a day without an answer, the action is rejected.
    Pending,
    /// The same, with a time limit of its own.
    PendingFor(Duration),
}

pub(crate) type Approve =
    dyn Fn(ApprovalRequest) -> BoxFuture<'static, Result<Decision, Error>> + Send + Sync;

/// Runs capabilities: each request at most once, and only when it is authorized and approved.
#[derive(Clone)]
pub struct Parade {
    store: Store,
    approve: Option<Arc<Approve>>,
}

#[derive(Default)]
pub struct ParadeBuilder {
    store: Option<Store>,
    approve: Option<Arc<Approve>>,
}

impl ParadeBuilder {
    /// Keeps requests here instead of in this process's memory.
    pub fn store(mut self, store: Store) -> Self {
        self.store = Some(store);
        self
    }

    /// Decides on requests that need approval. An error counts as a rejection.
    pub fn approve<F, Answer>(mut self, approve: F) -> Self
    where
        F: Fn(ApprovalRequest) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = Result<Decision, Error>> + Send + 'static,
    {
        self.approve = Some(Arc::new(move |request| Box::pin(approve(request))));
        self
    }

    pub fn build(self) -> Result<Parade, ConfigurationError> {
        let store = self.store.map_or_else(Store::memory, Ok)?;
        Ok(Parade { store, approve: self.approve })
    }
}

impl Parade {
    /// Without a [`store`](ParadeBuilder::store), a restart forgets every request.
    pub fn builder() -> ParadeBuilder {
        ParadeBuilder::default()
    }

    /// Runs one request in a Tokio task of its own. If the caller stops waiting, an action that
    /// has not begun is cancelled, and one that has begun still finishes and is recorded.
    pub async fn execute<Input, Output>(
        &self,
        capability: &Capability<Input, Output>,
        request: Request<Input>,
    ) -> Result<Outcome<Output>, ConfigurationError>
    where
        Input: Clone + Serialize + Send + Sync + 'static,
        Output: Serialize + DeserializeOwned + Send + 'static,
    {
        let evidence = Evidence {
            capability: capability.name.clone(),
            principal_id: request.principal_id.clone(),
            idempotency_key: request.idempotency_key.clone(),
            ..Evidence::default()
        };
        let (caller, outcome) = oneshot::channel();
        tokio::spawn(run(self.clone(), capability.clone(), request, evidence.clone(), caller));
        let Outcome { result, evidence } = outcome.await.unwrap_or_else(|_| {
            let message = "The Tokio runtime stopped before the outcome was known.".into();
            Ok(Outcome { result: Err(Stopped { status: Status::Unknown, message }), evidence })
        })?;
        let result = result.and_then(|value| {
            serde_json::from_value(value).map_err(|error| Stopped {
                status: Status::Unknown,
                message: format!("The action ran, but its saved result cannot be read: {error}"),
            })
        });
        Ok(Outcome { result, evidence })
    }
}

impl Host for Parade {
    fn has_approver(&self) -> bool {
        self.approve.is_some()
    }

    async fn claim(&self, evidence: Evidence) -> Result<Claim, Error> {
        self.store.claim(evidence).await
    }

    async fn record(&self, outcome: Saved) -> Result<(), Error> {
        self.store.record(outcome).await
    }

    async fn approve(&self, request: ApprovalRequest) -> Result<Decision, Error> {
        self.approve.as_ref().expect("the rules know of no approver")(request).await
    }
}

pub(crate) fn refused(error: impl std::fmt::Display) -> ConfigurationError {
    ConfigurationError(error.to_string())
}
