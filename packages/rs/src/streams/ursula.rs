use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::Duration,
};

use reqwest::{
    Client, Method, Response,
    header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    sync::watch,
    time::{Instant, sleep, timeout},
};

use super::Batch;
use crate::{
    ConfigurationError, Error,
    parade::refused,
    rules::{Kind, Machine, lock},
};

/// The events and replies of `packages/blood/ursula.blood`.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Event<'a> {
    Begin {
        goal: Goal,
        url: &'a str,
        bucket: &'a str,
        stream: &'a str,
        offset: Option<&'a str>,
        now: f64,
    },
    Answered {
        status: u16,
        start_offset: Option<String>,
        next_offset: Option<String>,
        is_up_to_date: bool,
        text: String,
        now: f64,
    },
    Failed {
        message: String,
        now: f64,
    },
    Woke {
        now: f64,
    },
    Arrived {
        text: String,
    },
    Quiet,
    Written,
    Closed,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Goal {
    Append,
    Write,
    Read,
    Follow,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Ask {
    Send { method: String, url: String, has_body: bool, is_numbered: bool, limit_ms: f64 },
    Sleep { ms: f64 },
    Keep,
    KeepSent,
    Count,
    Deliver { offset: String },
    Pass { events: Vec<Value>, offset: String },
    Listen { url: String, limit_ms: f64, quiet_ms: f64 },
    Wait { quiet_ms: f64 },
    Done,
    Fail { message: String },
}

/// Ursula accepts each number of an id once, and only in order.
pub(super) struct Producer {
    id: String,
    next: u64,
}

/// What goes along with an exchange that appends.
#[derive(Default)]
struct Sent<'a> {
    body: Vec<u8>,
    producer: Option<&'a mut Producer>,
}

/// Streams on an [Ursula](https://github.com/tonbo-io/ursula) server.
pub struct Ursula {
    client: Client,
    url: String,
    bucket: String,
    /// Tells whoever follows a stream that this process has appended to it.
    followed: Mutex<HashMap<String, watch::Sender<()>>>,
}

impl Ursula {
    /// `bucket` holds this application's streams, and is created when it is missing.
    pub fn new(
        url: impl Into<String>,
        bucket: impl Into<String>,
    ) -> Result<Self, ConfigurationError> {
        Self::with_headers(url, bucket, [("", ""); 0])
    }

    /// Sends these headers with every request, for example to a proxy that checks a login.
    pub fn with_headers<Text: AsRef<str>>(
        url: impl Into<String>,
        bucket: impl Into<String>,
        headers: impl IntoIterator<Item = (Text, Text)>,
    ) -> Result<Self, ConfigurationError> {
        let bucket = bucket.into();
        let is_plain =
            |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_';
        if !(4..=64).contains(&bucket.len()) || !bucket.chars().all(is_plain) {
            return Err(refused(
                "An Ursula bucket must be 4 to 64 lowercase letters, digits, - or _.",
            ));
        }
        let mut all = HeaderMap::new();
        for (name, value) in headers {
            let name = HeaderName::try_from(name.as_ref()).map_err(refused)?;
            all.insert(name, HeaderValue::try_from(value.as_ref()).map_err(refused)?);
        }
        all.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let client = Client::builder().default_headers(all).build().map_err(refused)?;
        Ok(Self { client, url: url.into(), bucket, followed: Mutex::default() })
    }

    pub(super) async fn append(&self, stream: &str, events: &[Value]) -> Result<(), Error> {
        if events.is_empty() {
            return Ok(());
        }
        let sent = Sent { body: serde_json::to_vec(events)?, producer: None };
        self.exchange(Goal::Append, stream, None, sent, |_| true).await?;
        self.tell_followers(stream);
        Ok(())
    }

    /// `producer` belongs to the writer, and is empty after a write that did not use its number.
    pub(super) async fn write(
        &self,
        stream: &str,
        events: &[Value],
        offset: Option<&str>,
        producer: &mut Option<Producer>,
    ) -> Result<Batch, Error> {
        let mut used = producer
            .take()
            .unwrap_or_else(|| Producer { id: uuid::Uuid::new_v4().to_string(), next: 0 });
        let number = used.next;
        let sent = Sent { body: serde_json::to_vec(events)?, producer: Some(&mut used) };
        let batch = self.only(Goal::Write, stream, offset, sent).await?;
        if used.next > number {
            *producer = Some(used);
        }
        self.tell_followers(stream);
        Ok(batch)
    }

    pub(super) async fn read(&self, stream: &str, offset: Option<&str>) -> Result<Batch, Error> {
        self.only(Goal::Read, stream, offset, Sent::default()).await
    }

    async fn only(
        &self,
        goal: Goal,
        stream: &str,
        offset: Option<&str>,
        sent: Sent<'_>,
    ) -> Result<Batch, Error> {
        let mut read = None;
        self.exchange(goal, stream, offset, sent, |batch| {
            read = Some(batch);
            true
        })
        .await?;
        read.ok_or_else(|| "Ursula's rules ended without a result.".into())
    }

    pub(super) async fn follow(
        &self,
        stream: &str,
        on_batch: impl FnMut(Batch) -> bool,
    ) -> Result<(), Error> {
        self.exchange(Goal::Follow, stream, None, Sent::default(), on_batch).await
    }

    fn tell_followers(&self, stream: &str) {
        let mut followed = lock(&self.followed);
        if let Some(followers) = followed.get(stream)
            && followers.send(()).is_err()
        {
            followed.remove(stream);
        }
    }

    fn written(&self, stream: &str) -> watch::Receiver<()> {
        let mut followed = lock(&self.followed);
        followed.retain(|_, followers| followers.receiver_count() > 0);
        followed.entry(stream.into()).or_default().subscribe()
    }

    /// Does what the rules ask for until they are done, and passes on what was read.
    async fn exchange(
        &self,
        goal: Goal,
        stream: &str,
        offset: Option<&str>,
        mut sent: Sent<'_>,
        mut on_batch: impl FnMut(Batch) -> bool,
    ) -> Result<(), Error> {
        let mut rules = Machine::new(Kind::Ursula)?;
        let started = Instant::now();
        let now = || started.elapsed().as_secs_f64() * 1000.0;
        let (url, bucket) = (&self.url, &self.bucket);
        let mut event = Event::Begin { goal, url, bucket, stream, offset, now: now() };
        let mut answer = String::new();
        let mut kept = Vec::new();
        let mut live = None;
        loop {
            let mut asks: VecDeque<Ask> = rules.step(&event)?;
            event = loop {
                match asks.pop_front().ok_or("Ursula's rules did not say what comes next.")? {
                    Ask::Send { method, url, has_body, is_numbered, limit_ms } => {
                        let body = if has_body { sent.body.clone() } else { Vec::new() };
                        let producer = sent.producer.as_deref().filter(|_| is_numbered);
                        break match self.send(&method, &url, body, producer, limit_ms).await {
                            Ok((response, text)) => {
                                let header = |name| response.get(name)?.to_str().ok();
                                let answered = Event::Answered {
                                    status: response.status,
                                    start_offset: header("stream-offset").map(String::from),
                                    next_offset: header("stream-next-offset").map(String::from),
                                    is_up_to_date: header("stream-up-to-date") == Some("true"),
                                    text: response.problem(&text),
                                    now: now(),
                                };
                                answer = text;
                                answered
                            }
                            Err(error) => Event::Failed { message: error.to_string(), now: now() },
                        };
                    }
                    Ask::Sleep { ms } => {
                        sleep(millis(ms)).await;
                        break Event::Woke { now: now() };
                    }
                    Ask::Keep => {
                        for line in answer.lines().filter(|line| !line.is_empty()) {
                            kept.push(serde_json::from_str(line)?);
                        }
                    }
                    Ask::KeepSent => kept = serde_json::from_slice(&sent.body)?,
                    Ask::Count => {
                        if let Some(producer) = &mut sent.producer {
                            producer.next += 1;
                        }
                    }
                    Ask::Deliver { offset } => {
                        if !on_batch(Batch { events: std::mem::take(&mut kept), offset }) {
                            return Ok(());
                        }
                    }
                    Ask::Pass { events, offset } => {
                        if !on_batch(Batch { events, offset }) {
                            return Ok(());
                        }
                    }
                    Ask::Listen { url, limit_ms, quiet_ms } => {
                        let written = self.written(stream);
                        let opened = Live::open(&self.client, &url, limit_ms, written).await;
                        break live.insert(opened).next(quiet_ms).await;
                    }
                    Ask::Wait { quiet_ms } => {
                        break live.as_mut().ok_or("Nothing is live.")?.next(quiet_ms).await;
                    }
                    Ask::Done => return Ok(()),
                    Ask::Fail { message } => return Err(message.into()),
                }
            };
        }
    }

    async fn send(
        &self,
        method: &str,
        url: &str,
        body: Vec<u8>,
        producer: Option<&Producer>,
        limit_ms: f64,
    ) -> Result<(Head, String), Error> {
        let method = Method::from_bytes(method.as_bytes())?;
        // Without a limit, a request caught by a server restart can wait forever.
        let mut request = self.client.request(method, url).timeout(millis(limit_ms)).body(body);
        if let Some(Producer { id, next }) = producer {
            request = request
                .header("producer-id", id)
                .header("producer-epoch", 0)
                .header("producer-seq", *next);
        }
        let response = request.send().await?;
        let head = Head { status: response.status().as_u16(), headers: response.headers().clone() };
        Ok((head, response.text().await?))
    }
}

struct Head {
    status: u16,
    headers: HeaderMap,
}

impl Head {
    fn get(&self, name: &str) -> Option<&HeaderValue> {
        self.headers.get(name)
    }

    fn problem(&self, text: &str) -> String {
        if self.status < 300 { String::new() } else { text.chars().take(200).collect() }
    }
}

/// One live connection. Cut connections are ordinary, so every end is the same.
struct Live {
    response: Option<Response>,
    written: watch::Receiver<()>,
    /// The start of a character whose other bytes have not arrived yet.
    cut: Vec<u8>,
}

impl Live {
    async fn open(client: &Client, url: &str, limit_ms: f64, written: watch::Receiver<()>) -> Self {
        let opened = timeout(millis(limit_ms), client.get(url).send()).await;
        let response = opened.ok().and_then(Result::ok).filter(|it| it.status().is_success());
        Self { response, written, cut: Vec::new() }
    }

    async fn next(&mut self, quiet_ms: f64) -> Event<'static> {
        let Some(response) = &mut self.response else { return Event::Closed };
        let arrived = tokio::select! {
            biased;
            chunk = response.chunk() => chunk,
            Ok(()) = self.written.changed() => return Event::Written,
            () = sleep(millis(quiet_ms)) => return Event::Quiet,
        };
        match arrived {
            Ok(Some(bytes)) => {
                self.cut.extend_from_slice(&bytes);
                let whole = match std::str::from_utf8(&self.cut) {
                    Ok(text) => text.len(),
                    Err(error) => error.valid_up_to(),
                };
                let rest = self.cut.split_off(whole);
                let text = std::mem::replace(&mut self.cut, rest);
                Event::Arrived { text: String::from_utf8(text).unwrap_or_default() }
            }
            _ => {
                self.response = None;
                Event::Closed
            }
        }
    }
}

fn millis(ms: f64) -> Duration {
    Duration::from_secs_f64(ms / 1000.0)
}
