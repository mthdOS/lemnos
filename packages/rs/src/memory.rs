use std::{collections::HashMap, sync::Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::watch;

use crate::{
    Evidence, Outcome,
    rules::{Kind, Machine, lock},
};

/// An outcome of any capability, with its result as JSON.
pub(crate) type Saved = Outcome<Value>;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Event<'a> {
    Claim { evidence: &'a Evidence },
    Record { evidence: &'a Evidence },
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Reply {
    Claimed { execution_id: String },
    Existing { execution_id: String },
    Conflict { execution_id: String },
    Settled,
    Refused { message: String },
}

pub(crate) enum Claim {
    Claimed(String),
    Existing(watch::Receiver<Option<Saved>>),
    Conflict(String),
}

/// Which requests this process has seen, and how they ended. A restart forgets them.
pub(crate) struct MemoryStore(Mutex<State>);

struct State {
    claims: Machine,
    outcomes: HashMap<String, watch::Sender<Option<Saved>>>,
}

impl MemoryStore {
    pub(crate) fn new() -> wasmtime::Result<Self> {
        let claims = Machine::new(Kind::Claims)?;
        Ok(Self(Mutex::new(State { claims, outcomes: HashMap::new() })))
    }

    pub(crate) fn claim(&self, mut evidence: Evidence) -> wasmtime::Result<Claim> {
        evidence.execution_id = uuid::Uuid::new_v4().to_string();
        let mut state = lock(&self.0);
        match state.claims.step(&Event::Claim { evidence: &evidence })? {
            Reply::Claimed { execution_id } => {
                state.outcomes.insert(execution_id.clone(), watch::Sender::new(None));
                Ok(Claim::Claimed(execution_id))
            }
            Reply::Existing { execution_id } => {
                Ok(Claim::Existing(state.outcomes[&execution_id].subscribe()))
            }
            Reply::Conflict { execution_id } => Ok(Claim::Conflict(execution_id)),
            Reply::Settled => wasmtime::bail!("Parade's rules answered a claim with \"settled\""),
            Reply::Refused { message } => wasmtime::bail!(message),
        }
    }

    pub(crate) fn record(&self, outcome: Saved) -> wasmtime::Result<()> {
        let mut state = lock(&self.0);
        if let Reply::Refused { message } =
            state.claims.step(&Event::Record { evidence: &outcome.evidence })?
        {
            wasmtime::bail!(message);
        }
        state.outcomes[&outcome.evidence.execution_id].send_replace(Some(outcome));
        Ok(())
    }
}
