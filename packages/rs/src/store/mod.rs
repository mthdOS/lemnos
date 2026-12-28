//! Which requests single actions have seen, and how they ended.

mod memory;
#[cfg(feature = "postgres")]
mod postgres;

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::watch;

use crate::{ConfigurationError, Error, Evidence, Outcome, parade::refused};
use memory::MemoryStore;

/// An outcome of any capability, with its result as JSON.
pub(crate) type Saved = Outcome<Value>;

pub(crate) enum Claim {
    Claimed(String),
    /// Holds the outcome once there is one.
    Existing(watch::Receiver<Option<Saved>>),
    Conflict(String),
}

/// Where [`Parade`](crate::Parade) keeps the requests it has seen, so that a repeat does not run
/// again.
#[derive(Clone)]
pub struct Store(Kind);

#[derive(Clone)]
enum Kind {
    Memory(Arc<MemoryStore>),
    #[cfg(feature = "postgres")]
    Postgres(Arc<postgres::PostgresStore>),
}

impl Store {
    /// In this process's memory, for development and tests. A restart forgets every request.
    pub fn memory() -> Result<Self, ConfigurationError> {
        Ok(Self(Kind::Memory(Arc::new(MemoryStore::new().map_err(refused)?))))
    }

    /// In a Postgres table that all your processes share, also those that use the TypeScript
    /// package. <https://parade.method.computer/database> has the SQL that creates it.
    #[cfg(feature = "postgres")]
    pub fn postgres(pool: sqlx::PgPool) -> Self {
        Self(Kind::Postgres(Arc::new(postgres::PostgresStore::new(pool))))
    }

    pub(crate) async fn claim(&self, evidence: Evidence) -> Result<Claim, Error> {
        match &self.0 {
            Kind::Memory(memory) => Ok(memory.claim(evidence)?),
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => postgres.claim(evidence).await,
        }
    }

    pub(crate) async fn record(&self, outcome: Saved) -> Result<(), Error> {
        match &self.0 {
            Kind::Memory(memory) => Ok(memory.record(outcome)?),
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => postgres.record(outcome).await,
        }
    }
}
