use std::{collections::HashMap, future::pending, sync::Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Row as _, postgres::PgRow};
use tokio::{
    sync::mpsc::{self, UnboundedReceiver, UnboundedSender},
    time::{Instant, sleep, sleep_until},
};

use super::Batch;
use crate::{
    Error,
    postgres::{millis, query},
    rules::{Kind, Machine, lock},
};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum Goal {
    Append,
    Write,
    Read,
}

/// The events and replies of one read or write in `packages/blood/postgres/streams.blood`.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Event<'a> {
    Begin { goal: Goal, stream: &'a str, offset: Option<&'a str>, now: f64 },
    Answered { rows: Vec<Row>, now: f64 },
    Failed { code: Option<String>, message: String, now: f64 },
    Woke,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Ask {
    Query { text: String, values: Vec<String>, has_events: bool, limit_ms: f64 },
    Sleep { ms: f64 },
    Done,
    KeepSent { offset: String },
    Keep { offset: String },
    Fail { message: String },
    GiveUp,
}

/// The ones for everyone who follows a stream.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Change {
    Follow { follower: u64, stream: String, now: f64 },
    Leave { follower: u64 },
    Written { stream: String },
    Answered { rows: Vec<Row>, now: f64 },
    Failed { code: Option<String>, message: String, now: f64 },
    Woke,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Task {
    Query { text: String, values: Vec<String>, limit_ms: f64 },
    Sleep { ms: f64 },
    Deliver { follower: u64, from: usize, to: usize, offset: String },
    Fail { follower: u64, message: String },
    GiveUp { follower: u64 },
}

/// The events stay here, because they can be large and the rules do not need them.
#[derive(Serialize)]
struct Row {
    stream: String,
    position: String,
}

fn rows(found: &[PgRow]) -> sqlx::Result<Vec<Row>> {
    let row = |row: &PgRow| {
        Ok(Row { stream: row.try_get("stream")?, position: row.try_get("position")? })
    };
    found.iter().map(row).collect()
}

fn events(found: &[PgRow]) -> Result<Vec<Value>, Error> {
    let mut events = Vec::new();
    for row in found {
        events.append(&mut serde_json::from_str(row.try_get("events")?)?);
    }
    Ok(events)
}

/// The code that Postgres gave the error, if it is one of its own.
fn code(error: &Error) -> Option<String> {
    let error = error.downcast_ref::<sqlx::Error>()?.as_database_error()?;
    Some(error.code()?.into_owned())
}

pub(super) struct Postgres {
    pool: PgPool,
    /// Reaches the task that looks for what is new, once someone has followed a stream.
    news: Mutex<Option<UnboundedSender<Order>>>,
}

/// What the callers tell that task.
enum Order {
    Follow(String, UnboundedSender<Result<Batch, Error>>),
    Written(String),
}

impl Postgres {
    pub(super) fn new(pool: PgPool) -> Self {
        Self { pool, news: Mutex::default() }
    }

    pub(super) async fn append(&self, stream: &str, events: &[Value]) -> Result<(), Error> {
        if events.is_empty() {
            return Ok(());
        }
        self.exchange(Goal::Append, stream, None, serde_json::to_string(events)?).await?;
        self.tell_followers(stream);
        Ok(())
    }

    pub(super) async fn write(
        &self,
        stream: &str,
        events: &[Value],
        offset: Option<&str>,
    ) -> Result<Batch, Error> {
        let sent = serde_json::to_string(events)?;
        let batch = self.exchange(Goal::Write, stream, offset, sent).await?;
        self.tell_followers(stream);
        Ok(batch)
    }

    pub(super) async fn read(&self, stream: &str, offset: Option<&str>) -> Result<Batch, Error> {
        self.exchange(Goal::Read, stream, offset, String::new()).await
    }

    pub(super) async fn follow(
        &self,
        stream: &str,
        mut on_batch: impl FnMut(Batch) -> bool,
    ) -> Result<(), Error> {
        let (sender, mut batches) = mpsc::unbounded_channel();
        self.order(Order::Follow(stream.into(), sender))?;
        while let Some(batch) = batches.recv().await {
            if !on_batch(batch?) {
                return Ok(());
            }
        }
        Err("Nobody looks for what is new in Postgres any more.".into())
    }

    fn order(&self, order: Order) -> Result<(), Error> {
        let mut news = lock(&self.news);
        // The task also ends with its Tokio runtime.
        let order = match news.as_ref() {
            Some(running) => match running.send(order) {
                Ok(()) => return Ok(()),
                Err(unsent) => unsent.0,
            },
            None => order,
        };
        let (sender, orders) = mpsc::unbounded_channel();
        let task = News::new(self.pool.clone())?;
        tokio::spawn(task.run(orders));
        let _ = sender.send(order);
        *news = Some(sender);
        Ok(())
    }

    fn tell_followers(&self, stream: &str) {
        if let Some(news) = &*lock(&self.news) {
            let _ = news.send(Order::Written(stream.into()));
        }
    }

    /// Does what the rules ask for until they are done. An append returns an empty batch.
    async fn exchange(
        &self,
        goal: Goal,
        stream: &str,
        offset: Option<&str>,
        sent: String,
    ) -> Result<Batch, Error> {
        let mut rules = Machine::new(Kind::Stream)?;
        let started = Instant::now();
        let now = || started.elapsed().as_secs_f64() * 1000.0;
        let mut event = Event::Begin { goal, stream, offset, now: now() };
        let mut found = Vec::new();
        let mut problem = None;
        loop {
            let [ask]: [Ask; 1] = rules.step(&event)?;
            event = match ask {
                Ask::Query { text, values, has_events, limit_ms } => {
                    let sent = has_events.then(|| sent.clone());
                    let values = values.into_iter().chain(sent).map(Some).collect();
                    match query(&self.pool, text, values, limit_ms).await {
                        Ok(answer) => {
                            found = answer;
                            Event::Answered { rows: rows(&found)?, now: now() }
                        }
                        Err(error) => {
                            let (code, message) = (code(&error), error.to_string());
                            problem = Some(error);
                            Event::Failed { code, message, now: now() }
                        }
                    }
                }
                Ask::Sleep { ms } => {
                    sleep(millis(ms)).await;
                    Event::Woke
                }
                Ask::Done => return Ok(Batch { events: Vec::new(), offset: String::new() }),
                Ask::KeepSent { offset } => {
                    return Ok(Batch { events: serde_json::from_str(&sent)?, offset });
                }
                Ask::Keep { offset } => return Ok(Batch { events: events(&found)?, offset }),
                Ask::Fail { message } => return Err(message.into()),
                Ask::GiveUp => return Err(problem.unwrap_or("Postgres failed.".into())),
            };
        }
    }
}

/// Looks for what is new in all the streams that this process follows.
struct News {
    pool: PgPool,
    rules: Machine,
    started: Instant,
    followers: HashMap<u64, UnboundedSender<Result<Batch, Error>>>,
    count: u64,
    /// What to do next, unless an order comes first.
    look: Option<(String, Vec<String>, f64)>,
    wake_at: Option<Instant>,
}

impl News {
    fn new(pool: PgPool) -> Result<Self, Error> {
        Ok(Self {
            pool,
            rules: Machine::new(Kind::Followers)?,
            started: Instant::now(),
            followers: HashMap::new(),
            count: 0,
            look: None,
            wake_at: None,
        })
    }

    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    /// Goes on until the streams are dropped. Followers hear of it when their channel closes.
    async fn run(mut self, mut orders: UnboundedReceiver<Order>) -> Result<(), Error> {
        loop {
            if let Some((text, values, limit_ms)) = self.look.take() {
                let pool = self.pool.clone();
                let values = values.into_iter().map(Some).collect();
                let looking = query(&pool, text, values, limit_ms);
                tokio::pin!(looking);
                let answer = loop {
                    tokio::select! {
                        answer = &mut looking => break answer,
                        order = orders.recv() => match order {
                            Some(order) => self.obey(order)?,
                            None => return Ok(()),
                        },
                    }
                };
                self.answered(answer)?;
                continue;
            }
            let wake_at = self.wake_at;
            let woke = async {
                match wake_at {
                    Some(at) => sleep_until(at).await,
                    None => pending().await,
                }
            };
            tokio::select! {
                () = woke => {
                    self.wake_at = None;
                    self.tell(&Change::Woke, &[], None)?;
                }
                order = orders.recv() => match order {
                    Some(order) => self.obey(order)?,
                    None => return Ok(()),
                },
            }
        }
    }

    fn obey(&mut self, order: Order) -> Result<(), Error> {
        let change = match order {
            Order::Follow(stream, follower) => {
                self.count += 1;
                self.followers.insert(self.count, follower);
                Change::Follow { follower: self.count, stream, now: self.now() }
            }
            Order::Written(stream) => Change::Written { stream },
        };
        self.tell(&change, &[], None)
    }

    fn answered(&mut self, answer: Result<Vec<PgRow>, Error>) -> Result<(), Error> {
        let gone: Vec<u64> =
            self.followers.iter().filter(|(_, it)| it.is_closed()).map(|(id, _)| *id).collect();
        for follower in gone {
            self.followers.remove(&follower);
            self.tell(&Change::Leave { follower }, &[], None)?;
        }
        let now = self.now();
        match answer {
            Ok(found) => self.tell(&Change::Answered { rows: rows(&found)?, now }, &found, None),
            Err(error) => {
                let (code, message) = (code(&error), error.to_string());
                self.tell(&Change::Failed { code, message, now }, &[], Some(&error))
            }
        }
    }

    fn tell(
        &mut self,
        change: &Change,
        found: &[PgRow],
        problem: Option<&Error>,
    ) -> Result<(), Error> {
        for task in self.rules.step::<Vec<Task>>(change)? {
            match task {
                Task::Query { text, values, limit_ms } => {
                    self.look = Some((text, values, limit_ms));
                }
                Task::Sleep { ms } => self.wake_at = Some(Instant::now() + millis(ms)),
                Task::Deliver { follower, from, to, offset } => {
                    if let Some(follower) = self.followers.get(&follower) {
                        let batch = events(&found[from..to]).map(|events| Batch { events, offset });
                        let _ = follower.send(batch);
                    }
                }
                Task::Fail { follower, message } => self.fail(follower, message),
                Task::GiveUp { follower } => {
                    self.fail(follower, problem.map_or_else(String::new, ToString::to_string));
                }
            }
        }
        Ok(())
    }

    fn fail(&mut self, follower: u64, message: String) {
        if let Some(follower) = self.followers.remove(&follower) {
            let _ = follower.send(Err(message.into()));
        }
    }
}
