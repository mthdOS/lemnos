use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgPool, Row as _, postgres::PgRow};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{Instant, sleep, timeout},
};

use super::{Claim, Saved};
use crate::{
    Error, Evidence, Outcome, Status, Stopped,
    outcome::Ending,
    rules::{Kind, Machine, lock},
};

/// The events and replies of `packages/blood/postgres.blood`.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Event<'a> {
    Claim { evidence: &'a Evidence },
    Record { execution_id: &'a str, status: Ending, now: f64 },
    Stay { running: Vec<String> },
    Answered { rows: Vec<Row>, now: f64 },
    Failed { now: f64 },
    Woke,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Ask {
    Query { text: String, values: Vec<String>, has_value: bool, limit_ms: f64 },
    Sleep { ms: f64 },
    Claimed { execution_id: String, stay_every_ms: f64 },
    Existing { execution_id: String },
    Conflict { execution_id: String },
    Settled { status: Ending },
    Lost { message: String },
    Done,
    Fail { message: String },
    GiveUp,
}

/// Only one of the queries returns more than the id.
#[derive(Serialize)]
struct Row {
    execution_id: String,
    input_hash: Option<String>,
    status: Option<String>,
    is_silent: Option<bool>,
}

/// An error in the form in which both languages save it.
#[derive(Deserialize)]
struct SavedError {
    message: String,
}

pub(super) struct PostgresStore {
    pool: PgPool,
    running: Arc<Mutex<Running>>,
    /// One wait for each action that callers here wait for, however many they are.
    waits: Arc<Mutex<HashMap<String, watch::Receiver<Option<Saved>>>>>,
}

/// The actions that this process is running, and the task that says so to the others.
#[derive(Default)]
struct Running {
    ids: HashSet<String>,
    task: Option<JoinHandle<()>>,
}

impl PostgresStore {
    pub(super) fn new(pool: PgPool) -> Self {
        Self { pool, running: Arc::default(), waits: Arc::default() }
    }

    pub(super) async fn claim(&self, mut evidence: Evidence) -> Result<Claim, Error> {
        evidence.execution_id = uuid::Uuid::new_v4().to_string();
        let mut exchange = Exchange::new(&self.pool, &Event::Claim { evidence: &evidence }, None)?;
        match exchange.next().await? {
            Ask::Claimed { execution_id, stay_every_ms } => {
                self.begin(execution_id.clone(), millis(stay_every_ms));
                Ok(Claim::Claimed(execution_id))
            }
            Ask::Conflict { execution_id } => Ok(Claim::Conflict(execution_id)),
            Ask::Existing { execution_id } => {
                evidence.execution_id = execution_id;
                Ok(Claim::Existing(self.wait(evidence, exchange)))
            }
            _ => Err(UNEXPECTED.into()),
        }
    }

    pub(super) async fn record(&self, Outcome { result, evidence }: Saved) -> Result<(), Error> {
        let id = evidence.execution_id;
        let (status, value) = match result {
            Ok(result) => (Ending::Succeeded, result),
            Err(Stopped { status, message }) => {
                (Ending::Stopped(status), json!({ "name": "Error", "message": message }))
            }
        };
        let event = Event::Record { execution_id: &id, status, now: 0.0 };
        let written = match Exchange::new(&self.pool, &event, Some(value.to_string())) {
            Ok(mut exchange) => exchange.next().await.map(|_| ()),
            Err(error) => Err(error),
        };
        self.end(&id);
        written
    }

    fn begin(&self, id: String, stay_every: Duration) {
        let mut running = lock(&self.running);
        running.ids.insert(id);
        // The task also ends with its Tokio runtime.
        if running.task.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let (pool, all) = (self.pool.clone(), self.running.clone());
        running.task = Some(tokio::spawn(async move {
            loop {
                sleep(stay_every).await;
                let ids = lock(&all).ids.iter().cloned().collect();
                // If this keeps failing, others report `Unknown` until the outcome is saved.
                if let Ok(mut exchange) = Exchange::new(&pool, &Event::Stay { running: ids }, None)
                {
                    let _ = exchange.next().await;
                }
            }
        }));
    }

    fn end(&self, id: &str) {
        let mut running = lock(&self.running);
        running.ids.remove(id);
        if running.ids.is_empty()
            && let Some(task) = running.task.take()
        {
            task.abort();
        }
    }

    fn wait(&self, evidence: Evidence, mut exchange: Exchange) -> watch::Receiver<Option<Saved>> {
        let id = evidence.execution_id.clone();
        let mut waits = lock(&self.waits);
        // A wait whose Tokio runtime stopped never ends.
        if let Some(outcome) = waits.get(&id).filter(|outcome| outcome.has_changed().is_ok()) {
            return outcome.clone();
        }
        let (sender, outcome) = watch::channel(None);
        waits.insert(id.clone(), outcome.clone());
        let waits = self.waits.clone();
        tokio::spawn(async move {
            let result = exchange.outcome().await;
            lock(&waits).remove(&id);
            sender.send_replace(Some(Outcome { result, evidence }));
        });
        outcome
    }
}

const UNEXPECTED: &str = "Parade's rules gave an answer that does not fit the question.";

/// Does what the rules ask for.
struct Exchange {
    pool: PgPool,
    rules: Machine,
    asks: VecDeque<Ask>,
    started: Instant,
    /// The result or error to save, as JSON. The rules never see it.
    value: Option<String>,
    /// The one in the last row.
    found: Option<String>,
    problem: Option<Error>,
}

impl Exchange {
    fn new(pool: &PgPool, event: &Event<'_>, value: Option<String>) -> Result<Self, Error> {
        let mut rules = Machine::new(Kind::Postgres)?;
        let asks = rules.step(event)?;
        let (pool, started) = (pool.clone(), Instant::now());
        Ok(Self { pool, rules, asks, started, value, found: None, problem: None })
    }

    /// Goes on until the rules have an answer.
    async fn next(&mut self) -> Result<Ask, Error> {
        loop {
            let event = match self.asks.pop_front().ok_or(UNEXPECTED)? {
                Ask::Query { text, values, has_value, limit_ms } => {
                    let answer = self.query(text, values, has_value, limit_ms).await;
                    let now = self.started.elapsed().as_secs_f64() * 1000.0;
                    match answer {
                        Ok(rows) => Event::Answered { rows, now },
                        Err(error) => {
                            self.problem = Some(error);
                            Event::Failed { now }
                        }
                    }
                }
                Ask::Sleep { ms } => {
                    sleep(millis(ms)).await;
                    Event::Woke
                }
                Ask::Fail { message } => return Err(message.into()),
                Ask::GiveUp => return Err(self.problem.take().unwrap_or(UNEXPECTED.into())),
                answer => return Ok(answer),
            };
            self.asks = self.rules.step(&event)?;
        }
    }

    async fn query(
        &mut self,
        text: String,
        values: Vec<String>,
        has_value: bool,
        limit_ms: f64,
    ) -> Result<Vec<Row>, Error> {
        // The text comes from the rules, and everything that callers send is in the values.
        let mut query = sqlx::query(AssertSqlSafe(text));
        for value in values {
            query = query.bind(value);
        }
        if has_value {
            query = query.bind(self.value.clone());
        }
        let rows =
            timeout(millis(limit_ms), query.fetch_all(&self.pool)).await.map_err(|_| {
                format!("Postgres did not answer within {} seconds.", limit_ms / 1000.0)
            })??;
        self.found = rows.first().and_then(|row| optional(row, "value"));
        rows.iter()
            .map(|row| {
                Ok(Row {
                    execution_id: row.try_get("execution_id")?,
                    input_hash: optional(row, "input_hash"),
                    status: optional(row, "status"),
                    is_silent: optional(row, "is_silent"),
                })
            })
            .collect()
    }

    async fn outcome(&mut self) -> Result<Value, Stopped> {
        let unknown = |message| Stopped { status: Status::Unknown, message };
        match self.next().await {
            Ok(Ask::Settled { status }) => {
                load(status, self.found.as_deref()).map_err(|error| {
                    unknown(format!("The saved outcome of this action cannot be read: {error}"))
                })?
            }
            Ok(Ask::Lost { message }) => Err(unknown(message)),
            Ok(_) => Err(unknown(UNEXPECTED.into())),
            Err(error) => Err(unknown(error.to_string())),
        }
    }
}

/// `None` also when the query does not return this column.
fn optional<'r, Column>(row: &'r PgRow, name: &str) -> Option<Column>
where
    Column: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    row.try_get(name).ok()
}

fn load(status: Ending, value: Option<&str>) -> serde_json::Result<Result<Value, Stopped>> {
    Ok(match status {
        // TypeScript saves nothing for a function that returns nothing.
        Ending::Succeeded => Ok(value.map_or(Ok(Value::Null), serde_json::from_str)?),
        // Someone who settles an action by hand may leave the error out.
        Ending::Stopped(status) => {
            let error = value.map(serde_json::from_str::<SavedError>).transpose()?;
            let message = error.map_or("No error was saved.".into(), |error| error.message);
            Err(Stopped { status, message })
        }
    })
}

fn millis(ms: f64) -> Duration {
    Duration::from_secs_f64(ms / 1000.0)
}
