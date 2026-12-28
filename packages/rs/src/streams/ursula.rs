use std::{collections::VecDeque, time::Duration};

use reqwest::{
    Client, Method, Response,
    header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::{Instant, sleep, timeout};

use super::Batch;
use crate::{
    ConfigurationError, Error,
    parade::refused,
    rules::{Kind, Machine},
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
    Quiet {
        now: f64,
    },
    Closed,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Goal {
    Append,
    Read,
    Follow,
}

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Ask {
    Send { method: String, url: String, has_body: bool, limit_ms: f64 },
    Sleep { ms: f64 },
    Keep,
    Deliver { offset: String },
    Pass { events: Vec<Value>, offset: String },
    Listen { url: String, limit_ms: f64, quiet_ms: f64 },
    Wait,
    Done,
    Fail { message: String },
}

/// Streams on an [Ursula](https://github.com/tonbo-io/ursula) server.
pub struct Ursula {
    client: Client,
    url: String,
    bucket: String,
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
        Ok(Self { client, url: url.into(), bucket })
    }

    pub(super) async fn append(&self, stream: &str, events: &[Value]) -> Result<(), Error> {
        if events.is_empty() {
            return Ok(());
        }
        let body = serde_json::to_vec(events)?;
        self.exchange(Goal::Append, stream, None, body, |_| true).await
    }

    pub(super) async fn read(&self, stream: &str, offset: Option<&str>) -> Result<Batch, Error> {
        let mut read = None;
        self.exchange(Goal::Read, stream, offset, Vec::new(), |batch| {
            read = Some(batch);
            true
        })
        .await?;
        read.ok_or_else(|| "Ursula's rules ended a read without a result.".into())
    }

    pub(super) async fn follow(
        &self,
        stream: &str,
        on_batch: impl FnMut(Batch) -> bool,
    ) -> Result<(), Error> {
        self.exchange(Goal::Follow, stream, None, Vec::new(), on_batch).await
    }

    /// Does what the rules ask for until they are done, and passes on what was read.
    async fn exchange(
        &self,
        goal: Goal,
        stream: &str,
        offset: Option<&str>,
        body: Vec<u8>,
        mut on_batch: impl FnMut(Batch) -> bool,
    ) -> Result<(), Error> {
        let mut rules = Machine::new(Kind::Ursula)?;
        let started = Instant::now();
        let now = || started.elapsed().as_secs_f64() * 1000.0;
        let (url, bucket) = (&self.url, &self.bucket);
        let mut event = Event::Begin { goal, url, bucket, stream, offset, now: now() };
        let mut answer = String::new();
        let mut kept = Vec::new();
        let mut live = Live::closed();
        loop {
            let mut asks: VecDeque<Ask> = rules.step(&event)?;
            event = loop {
                match asks.pop_front().ok_or("Ursula's rules did not say what comes next.")? {
                    Ask::Send { method, url, has_body, limit_ms } => {
                        let body = if has_body { body.clone() } else { Vec::new() };
                        break match self.send(&method, &url, body, limit_ms).await {
                            Ok((response, text)) => {
                                let header = |name| response.get(name)?.to_str().ok();
                                let answered = Event::Answered {
                                    status: response.status,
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
                        live = Live::open(&self.client, &url, limit_ms, quiet_ms).await;
                        break live.next(now).await;
                    }
                    Ask::Wait => break live.next(now).await,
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
        limit_ms: f64,
    ) -> Result<(Head, String), Error> {
        let method = Method::from_bytes(method.as_bytes())?;
        // Without a limit, a request caught by a server restart can wait forever.
        let request = self.client.request(method, url).timeout(millis(limit_ms)).body(body);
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
    quiet: Duration,
    /// The start of a character whose other bytes have not arrived yet.
    cut: Vec<u8>,
}

impl Live {
    fn closed() -> Self {
        Self { response: None, quiet: Duration::ZERO, cut: Vec::new() }
    }

    async fn open(client: &Client, url: &str, limit_ms: f64, quiet_ms: f64) -> Self {
        let opened = timeout(millis(limit_ms), client.get(url).send()).await;
        let response = opened.ok().and_then(Result::ok).filter(|it| it.status().is_success());
        Self { response, quiet: millis(quiet_ms), cut: Vec::new() }
    }

    async fn next(&mut self, now: impl Fn() -> f64) -> Event<'static> {
        let Some(response) = &mut self.response else { return Event::Closed };
        match timeout(self.quiet, response.chunk()).await {
            Err(_) => Event::Quiet { now: now() },
            Ok(Ok(Some(bytes))) => {
                self.cut.extend_from_slice(&bytes);
                let whole = match std::str::from_utf8(&self.cut) {
                    Ok(text) => text.len(),
                    Err(error) => error.valid_up_to(),
                };
                let rest = self.cut.split_off(whole);
                let text = std::mem::replace(&mut self.cut, rest);
                Event::Arrived { text: String::from_utf8(text).unwrap_or_default() }
            }
            Ok(_) => {
                self.response = None;
                Event::Closed
            }
        }
    }
}

fn millis(ms: f64) -> Duration {
    Duration::from_secs_f64(ms / 1000.0)
}
