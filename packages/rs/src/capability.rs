use std::{fmt, sync::Arc};

use futures_util::future::BoxFuture;

use crate::{ConfigurationError, Error};

/// One request to run a capability.
#[derive(Clone, Debug)]
pub struct Request<Input> {
    pub input: Input,
    /// On whose behalf the action runs.
    pub principal_id: String,
    /// Names this one operation. Repeating it returns the first outcome.
    pub idempotency_key: String,
}

/// What `execute` gets besides its input.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Context {
    pub principal_id: String,
    /// Pass this to the service you call, so that it can recognize a repeat.
    pub idempotency_key: String,
}

/// Why `execute` failed. Any error that `?` turns into one is an unknown outcome, because the
/// action may have happened before the error came up.
#[derive(Debug)]
pub struct ActionError {
    pub(crate) message: String,
    pub(crate) known: bool,
}

impl ActionError {
    /// States that the action definitely did not happen.
    pub fn known(error: impl fmt::Display) -> Self {
        Self { message: error.to_string(), known: true }
    }
}

impl<E: fmt::Display> From<E> for ActionError {
    fn from(error: E) -> Self {
        Self { message: error.to_string(), known: false }
    }
}

type Authorize<Input> = Arc<dyn Fn(Request<Input>) -> BoxFuture<'static, bool> + Send + Sync>;
type Approval<Input> = Arc<dyn Fn(&Request<Input>) -> bool + Send + Sync>;
type Recover<Input, Output> =
    Arc<dyn Fn(Input, Context) -> BoxFuture<'static, Result<Option<Output>, Error>> + Send + Sync>;
type Execute<Input, Output> =
    Arc<dyn Fn(Input, Context) -> BoxFuture<'static, Result<Output, ActionError>> + Send + Sync>;

/// What a swarm may do when an action started and the machine that ran it died.
pub(crate) enum Recovery<Input, Output> {
    None,
    Repeat,
    Ask(Recover<Input, Output>),
}

/// One action of your application: who may run it, when a person must approve it, and what it
/// does.
pub struct Capability<Input, Output> {
    pub(crate) name: String,
    pub(crate) authorize: Authorize<Input>,
    pub(crate) approval: Option<Approval<Input>>,
    pub(crate) execute: Execute<Input, Output>,
    pub(crate) recovery: Arc<Recovery<Input, Output>>,
}

impl<Input, Output> Clone for Capability<Input, Output> {
    fn clone(&self) -> Self {
        Self {
            name: self.name.clone(),
            authorize: self.authorize.clone(),
            approval: self.approval.clone(),
            execute: self.execute.clone(),
            recovery: self.recovery.clone(),
        }
    }
}

impl<Input, Output> Capability<Input, Output> {
    pub fn builder(name: impl Into<String>) -> CapabilityBuilder<Input, Output> {
        CapabilityBuilder {
            name: name.into(),
            authorize: None,
            approval: None,
            execute: None,
            recovery: Recovery::None,
        }
    }
}

pub struct CapabilityBuilder<Input, Output> {
    name: String,
    authorize: Option<Authorize<Input>>,
    approval: Option<Approval<Input>>,
    execute: Option<Execute<Input, Output>>,
    recovery: Recovery<Input, Output>,
}

impl<Input, Output> CapabilityBuilder<Input, Output> {
    /// Decides whether this principal may run the action with this input. Required.
    pub fn authorize<F, Answer>(mut self, authorize: F) -> Self
    where
        F: Fn(Request<Input>) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = bool> + Send + 'static,
    {
        self.authorize = Some(Arc::new(move |request| Box::pin(authorize(request))));
        self
    }

    /// Returns whether a person has to approve this request. Without it, nobody has to.
    pub fn approval(
        mut self,
        approval: impl Fn(&Request<Input>) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.approval = Some(Arc::new(approval));
        self
    }

    /// Does the action. Required.
    pub fn execute<F, Answer>(mut self, execute: F) -> Self
    where
        F: Fn(Input, Context) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = Result<Output, ActionError>> + Send + 'static,
    {
        self.execute = Some(Arc::new(move |input, context| Box::pin(execute(input, context))));
        self
    }

    /// Lets a swarm run `execute` again after its outcome was lost. Correct only when the service
    /// that it calls ignores a repeated idempotency key.
    pub fn recover_by_repeating(mut self) -> Self {
        self.recovery = Recovery::Repeat;
        self
    }

    /// Lets a swarm ask the service whether an action happened after its outcome was lost.
    /// Return the result if it did, and `None` when there is no sign of it.
    pub fn recover<F, Answer>(mut self, recover: F) -> Self
    where
        F: Fn(Input, Context) -> Answer + Send + Sync + 'static,
        Answer: Future<Output = Result<Option<Output>, Error>> + Send + 'static,
    {
        self.recovery =
            Recovery::Ask(Arc::new(move |input, context| Box::pin(recover(input, context))));
        self
    }

    pub fn build(self) -> Result<Capability<Input, Output>, ConfigurationError> {
        let missing = |what| ConfigurationError(format!("A capability needs {what}."));
        if self.name.trim().is_empty() {
            return Err(missing("a name"));
        }
        Ok(Capability {
            name: self.name,
            authorize: self.authorize.ok_or_else(|| missing("an authorize function"))?,
            approval: self.approval,
            execute: self.execute.ok_or_else(|| missing("an execute function"))?,
            recovery: Arc::new(self.recovery),
        })
    }
}
