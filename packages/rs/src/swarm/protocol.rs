//! The events and asks of `packages/blood/swarm`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::agent::Failure;
use crate::{Evidence, Status};

/// A value that the rules pass on unread, or why it cannot be saved.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Json {
    Result(Value),
    Problem(String),
}

impl Json {
    pub(super) fn of(value: serde_json::Result<Value>) -> Self {
        value.map_or_else(|error| Self::Problem(error.to_string()), Self::Result)
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Recovers {
    None,
    Repeat,
    Ask,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(super) enum Call {
    Step { name: String, cost: f64, needs: Vec<String> },
    Act { name: String, recovery: Recovers, input: Value, problem: Option<String> },
    Delegate { agent: String, children: Vec<Child>, problem: Option<String> },
}

/// For `tasks`, or for calls: how many at once, and how many may start in a second.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Limit {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tasks: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calls: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub per_second: Option<f64>,
}

#[derive(Serialize)]
pub(super) struct Child {
    pub agent: String,
    pub input: Value,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(super) enum AttemptEvent {
    Logged {
        reason: String,
        lines: Vec<Value>,
        offset: String,
    },
    NotLogged {
        reason: String,
        error: Failure,
    },
    Woke {
        wake: String,
    },
    Called {
        call: Call,
    },
    Returned {
        #[serde(flatten)]
        json: Json,
    },
    Worked {
        #[serde(flatten)]
        json: Json,
    },
    Crashed {
        error: Failure,
        is_final: bool,
    },
    TimedOut {
        ms: f64,
    },
    Threw {
        error: Failure,
    },
    Postponed {
        after_ms: f64,
        for_at_most_ms: f64,
        now: f64,
        error: Failure,
    },
    Refused {
        error: Failure,
    },
    Claiming {
        input_fingerprint: String,
    },
    Approving,
    Approved,
    Pending {
        expires_at: f64,
    },
    Recording {
        outcome: SavedOutcome,
    },
    Executed,
    Found {
        input_fingerprint: String,
        #[serde(flatten)]
        json: Json,
    },
    NotFound,
}

/// An action's outcome as streams hold it.
#[derive(Serialize, Deserialize)]
pub(super) struct SavedOutcome {
    pub status: SavedStatus,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Failure>,
    pub evidence: Evidence,
}

#[derive(PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum SavedStatus {
    Succeeded,
    #[serde(untagged)]
    Stopped(Status),
}

/// How one task ended, as streams hold it.
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(super) enum Settled {
    Succeeded {
        #[serde(default)]
        result: Value,
    },
    Failed {
        error: Failure,
    },
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(super) enum AttemptAsk {
    Log {
        reason: String,
        stream: String,
        offset: Option<String>,
        line: Value,
    },
    Sleep {
        wake: String,
        ms: f64,
    },
    Run {
        run: String,
        task: String,
        principal_id: String,
        agent: String,
        #[serde(default)]
        input: Value,
    },
    Work,
    Execute {
        #[serde(default)]
        input: Value,
        idempotency_key: String,
    },
    Recover {
        #[serde(default)]
        input: Value,
        idempotency_key: String,
    },
    Claimed {
        execution_id: String,
    },
    AskPerson {
        approval_id: String,
    },
    Decided {
        approved: bool,
    },
    Recorded,
    StoreFailed {
        error: Failure,
    },
    Answer {
        #[serde(default)]
        result: Value,
        error: Option<Failure>,
    },
    Rethrow,
    Abort,
    Report {
        error: Failure,
    },
    Forget,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(super) enum WorkerEvent {
    Begin { setup: Setup },
    Listed { lines: Vec<Value> },
    Followed { run: String, lines: Vec<Value> },
    Limited { lines: Vec<Value> },
    Wrote { stream: String, error: Option<Failure> },
    Tick { now: f64 },
    Seen { worker: String, offset: Option<String>, now: f64 },
    Attempt { claim: String, event: AttemptEvent },
    Stop,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Setup {
    pub worker: String,
    pub agents: Vec<String>,
    pub limits: Vec<Limit>,
    pub concurrency: usize,
    pub silent_after_ms: f64,
    pub seed: u64,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
pub(super) enum WorkerAsk {
    Append {
        stream: String,
        line: Value,
    },
    Write {
        stream: String,
        lines: Vec<Value>,
    },
    #[serde(rename_all = "camelCase")]
    WriteLimits {
        stream: String,
        lines: Vec<Value>,
        is_timed: bool,
    },
    Follow {
        run: String,
        stream: String,
    },
    FollowLimits {
        stream: String,
    },
    Leave {
        run: String,
    },
    Look {
        worker: String,
        stream: String,
        offset: Option<String>,
    },
    Attempt {
        claim: String,
        ask: AttemptAsk,
    },
    Report {
        error: Failure,
    },
    Stopped,
}
