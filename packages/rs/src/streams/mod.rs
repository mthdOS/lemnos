//! Append-only streams, which hold all of a swarm's state.

pub(crate) mod memory;
pub(crate) mod ursula;

use std::sync::Arc;

use serde_json::Value;

use crate::Error;
use memory::Memory;
use ursula::Ursula;

/// Events read from one stream, and the offset to continue reading from.
pub(crate) struct Batch {
    pub events: Vec<Value>,
    pub offset: String,
}

/// Where a swarm keeps its state. Every worker of one swarm needs the same streams.
#[derive(Clone)]
pub struct Streams(Kind);

#[derive(Clone)]
enum Kind {
    Memory(Arc<Memory>),
    Ursula(Arc<Ursula>),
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

    /// May write the events twice when an answer is lost.
    pub(crate) async fn append(&self, stream: &str, events: Vec<Value>) -> Result<(), Error> {
        match &self.0 {
            Kind::Memory(memory) => memory.append(stream, events),
            Kind::Ursula(ursula) => ursula.append(stream, &events).await?,
        }
        Ok(())
    }

    /// Everything after `offset`, including every append that finished before this began.
    pub(crate) async fn read(&self, stream: &str, offset: Option<&str>) -> Result<Batch, Error> {
        match &self.0 {
            Kind::Memory(memory) => Ok(memory.read(stream, offset)),
            Kind::Ursula(ursula) => ursula.read(stream, offset).await,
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
        }
    }
}
