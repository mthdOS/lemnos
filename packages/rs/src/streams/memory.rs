use std::{collections::HashMap, sync::Mutex};

use serde_json::Value;
use tokio::sync::watch;

use super::Batch;
use crate::rules::lock;

#[derive(Default)]
pub(crate) struct Memory {
    logs: Mutex<HashMap<String, Vec<Value>>>,
    changed: watch::Sender<()>,
}

impl Memory {
    pub(super) fn append(&self, stream: &str, events: Vec<Value>) {
        lock(&self.logs).entry(stream.into()).or_default().extend(events);
        self.changed.send_replace(());
    }

    pub(super) fn read(&self, stream: &str, offset: Option<&str>) -> Batch {
        let logs = lock(&self.logs);
        let log = logs.get(stream).map_or(&[][..], Vec::as_slice);
        let start = offset.and_then(|offset| offset.parse().ok()).unwrap_or(0);
        Batch { events: log[start..].to_vec(), offset: log.len().to_string() }
    }

    pub(super) async fn follow(&self, stream: &str, mut on_batch: impl FnMut(Batch) -> bool) {
        let mut changed = self.changed.subscribe();
        let mut offset = None;
        loop {
            changed.mark_unchanged();
            let batch = self.read(stream, offset.as_deref());
            offset = Some(batch.offset.clone());
            if !batch.events.is_empty() && !on_batch(batch) {
                return;
            }
            // Cannot fail, because `self` holds the sender.
            let _ = changed.changed().await;
        }
    }
}
