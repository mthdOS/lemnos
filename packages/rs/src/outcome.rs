use std::{error::Error, fmt};

use serde::{Deserialize, Serialize};

/// What identifies one execution.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Evidence {
    pub execution_id: String,
    pub capability: String,
    pub principal_id: String,
    pub idempotency_key: String,
    pub input_fingerprint: String,
}

/// How one request ended.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Outcome<Output> {
    pub result: Result<Output, Stopped>,
    pub evidence: Evidence,
}

/// Why there is no result.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Stopped {
    pub status: Status,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Denied,
    Rejected,
    Failed,
    Cancelled,
    /// The action may have happened. Check before anyone tries it again.
    Unknown,
}

/// Every way to end, as the rules and the store spell it.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Ending {
    Succeeded,
    #[serde(untagged)]
    Stopped(Status),
}

impl fmt::Display for Stopped {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.status, self.message)
    }
}

impl Error for Stopped {}

/// The request or declaration itself is wrong. Nothing ran and nothing was saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigurationError(pub(crate) String);

impl fmt::Display for ConfigurationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl Error for ConfigurationError {}
