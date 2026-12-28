//! Append-only streams, which hold all of a swarm's state.

pub(crate) mod memory;
#[cfg(feature = "postgres")]
mod postgres;
pub(crate) mod ursula;

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::Mutex;

use crate::Error;
use memory::Memory;
use ursula::{Producer, Ursula};

/// Events read from one stream, and the offset to continue reading from.
pub(crate) struct Batch {
    pub events: Vec<Value>,
    pub offset: String,
}

/// Appends to one stream. Its clones are the same writer.
#[derive(Clone)]
pub(crate) struct Writer {
    streams: Streams,
    stream: String,
    /// Held for a whole write: Ursula takes two requests with the same number for a repeat.
    producer: Arc<Mutex<Option<Producer>>>,
}

impl Writer {
    /// Appends, and returns everything after `offset` up to and including the new events.
    pub async fn write(&self, events: Vec<Value>, offset: Option<&str>) -> Result<Batch, Error> {
        let mut producer = self.producer.lock().await;
        match &self.streams.0 {
            Kind::Memory(memory) => {
                memory.append(&self.stream, events);
                Ok(memory.read(&self.stream, offset))
            }
            Kind::Ursula(ursula) => {
                ursula.write(&self.stream, &events, offset, &mut producer).await
            }
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => {
                // Postgres needs no turns.
                drop(producer);
                postgres.write(&self.stream, &events, offset).await
            }
        }
    }
}

/// Where a swarm keeps its state. Every worker of one swarm needs the same streams.
#[derive(Clone)]
pub struct Streams(Kind);

#[derive(Clone)]
enum Kind {
    Memory(Arc<Memory>),
    Ursula(Arc<Ursula>),
    #[cfg(feature = "postgres")]
    Postgres(Arc<postgres::Postgres>),
}

impl From<Ursula> for Streams {
    fn from(ursula: Ursula) -> Self {
        Self(Kind::Ursula(Arc::new(ursula)))
    }
}

impl Streams {
    /// Streams in this process's memory, for development and tests. Other processes cannot see
    /// them, and a restart loses them.
    pub fn memory() -> Self {
        Self(Kind::Memory(Arc::new(Memory::default())))
    }

    /// Streams in two Postgres tables that all your processes share, also those that use the
    /// TypeScript package. <https://parade.method.computer/postgres> has the SQL that creates them.
    #[cfg(feature = "postgres")]
    pub fn postgres(pool: sqlx::PgPool) -> Self {
        Self(Kind::Postgres(Arc::new(postgres::Postgres::new(pool))))
    }

    pub(crate) fn writer(&self, stream: String) -> Writer {
        Writer { streams: self.clone(), stream, producer: Arc::default() }
    }

    /// May write the events twice when an answer is lost.
    pub(crate) async fn append(&self, stream: &str, events: Vec<Value>) -> Result<(), Error> {
        match &self.0 {
            Kind::Memory(memory) => memory.append(stream, events),
            Kind::Ursula(ursula) => ursula.append(stream, &events).await?,
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => postgres.append(stream, &events).await?,
        }
        Ok(())
    }

    /// Everything after `offset`, including every append that finished before this began.
    pub(crate) async fn read(&self, stream: &str, offset: Option<&str>) -> Result<Batch, Error> {
        match &self.0 {
            Kind::Memory(memory) => Ok(memory.read(stream, offset)),
            Kind::Ursula(ursula) => ursula.read(stream, offset).await,
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => postgres.read(stream, offset).await,
        }
    }

    /// Passes on everything in the stream and then whatever is added, until an error or until
    /// `on_batch` returns `false`.
    pub(crate) async fn follow(
        &self,
        stream: &str,
        on_batch: impl FnMut(Batch) -> bool + Send,
    ) -> Result<(), Error> {
        match &self.0 {
            Kind::Memory(memory) => {
                memory.follow(stream, on_batch).await;
                Ok(())
            }
            Kind::Ursula(ursula) => ursula.follow(stream, on_batch).await,
            #[cfg(feature = "postgres")]
            Kind::Postgres(postgres) => postgres.follow(stream, on_batch).await,
        }
    }
}
