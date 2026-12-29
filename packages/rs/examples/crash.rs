//! A worker with the agents of `packages/ts/scripts/crash/agents.ts`, for its mixed crash test.

use std::time::{Duration, SystemTime};

use parade::{
    ActionError, Agent, Capability, Context, Decision, StepOptions, Streams, Swarm, Task, TryLater,
    Ursula, WorkerOptions,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::time::sleep;

type Error = Box<dyn std::error::Error + Send + Sync>;

/// Two tasks at a time may use a desk. The runs share the desks.
const DESKS: usize = 100;
const KINDS: [&str; 4] = ["repeat", "ask", "neither", "approved"];

#[derive(Clone, Serialize, Deserialize)]
struct Text {
    text: String,
}

#[derive(Serialize, Deserialize)]
struct Draft {
    n: usize,
}

#[derive(Serialize, Deserialize)]
struct Sent {
    key: String,
    kind: String,
    status: String,
    text: String,
}

#[derive(Serialize, Deserialize)]
struct Size {
    size: usize,
}

async fn call(service: &str, path: &str, body: Value) -> Result<Option<String>, Error> {
    let request = reqwest::Client::new().post(format!("{service}{path}")).body(body.to_string());
    let answer = request.timeout(Duration::from_millis(1_500)).send().await?.text().await?;
    Ok(serde_json::from_str::<Value>(&answer)?["text"].as_str().map(String::from))
}

fn action(kind: &'static str, service: &str) -> Capability<Text, String> {
    let (acts, asks) = (service.to_string(), service.to_string());
    let builder = Capability::builder(format!("send.{kind}"))
        .authorize(|_| async { true })
        .approval(move |_| kind == "approved")
        .execute(move |Text { text }: Text, context: Context| {
            let service = acts.clone();
            async move {
                let body = json!({ "key": context.idempotency_key, "text": text, "kind": kind });
                call(&service, "/do", body).await?.ok_or_else(|| ActionError::from("no text"))
            }
        });
    let builder = match kind {
        "repeat" => builder.recover_by_repeating(),
        "ask" => builder.recover(move |_, context| {
            let service = asks.clone();
            async move { call(&service, "/ask", json!({ "key": context.idempotency_key })).await }
        }),
        _ => builder,
    };
    builder.build().expect("the capability is complete")
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let [url, space, service] = &arguments[..] else { return Err("url space service".into()) };
    let actions = KINDS.map(|kind| action(kind, service));

    let desks = service.clone();
    let writer = Agent::new("writer", move |Draft { n }: Draft, task: Task| {
        let (actions, service) = (actions.clone(), desks.clone());
        async move {
            let key = format!("{}/{}", task.run_id, task.id);
            let visit = json!({ "key": key, "desk": n % DESKS });
            task.step("sit down", || call(&service, "/sit", visit.clone())).await?;
            let mut text = n.to_string();
            let mut sent = Vec::new();
            for i in 0..4 {
                let needs = vec!["model".into()];
                let options = StepOptions { needs, ..StepOptions::default() };
                let think = task.step_with("think", options, || async {
                    // Never the same twice, like a model's answer.
                    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?;
                    sleep(Duration::from_millis(50 + u64::from(now.subsec_micros() % 150))).await;
                    if now.subsec_micros() % 100 < 15 {
                        return Err(TryLater::new("busy", Duration::from_millis(100)).into());
                    }
                    Ok(format!("{text}>{:x}", now.subsec_nanos()))
                });
                text = think.await?;
                let kind = (n + i) % 4;
                let outcome = task.act(&actions[kind], Text { text: text.clone() }).await?;
                let status = match outcome.result {
                    Ok(_) => "succeeded".into(),
                    Err(stopped) => format!("{:?}", stopped.status).to_lowercase(),
                };
                let key = outcome.evidence.idempotency_key;
                sent.push(Sent { key, kind: KINDS[kind].into(), status, text: text.clone() });
            }
            task.step("get up", || call(&service, "/leave", visit)).await?;
            Ok(sent)
        }
    })
    .needs(|Draft { n }| vec![format!("desk:{}", n % DESKS)]);
    let writers = writer.clone();
    let lead = Agent::new("lead", move |Size { size }: Size, task: Task| {
        let writer = writers.clone();
        async move {
            let drafts = task.delegate(&writer, (0..size).map(|n| Draft { n })).await?;
            let results = drafts.into_iter().map(|draft| match draft {
                Ok(sent) => json!(sent),
                Err(error) => json!(error.message),
            });
            Ok(results.collect::<Vec<Value>>())
        }
    });
    let service = service.clone();
    let streams: Streams = if url.starts_with("postgres") {
        let options = url.parse::<PgConnectOptions>()?.options([("search_path", space)]);
        Streams::postgres(PgPoolOptions::new().connect_lazy_with(options))
    } else {
        Ursula::new(url, space)?.into()
    };
    let swarm = Swarm::builder(streams)
        .agent(&lead)
        .agent(&writer)
        .limit("desk", 2)
        .call_limit("model", 30)
        .calls_per_second("model", 300.0)
        .approve(move |request| {
            let service = service.clone();
            async move {
                call(&service, "/approve", json!({ "key": request.approval_id })).await?;
                Ok(Decision::PendingFor(Duration::from_secs(20)))
            }
        })
        .build()?;
    let _worker = swarm.work(WorkerOptions {
        concurrency: 20,
        silent_after: Duration::from_millis(1_500),
        step_timeout: Duration::from_secs(15),
        on_error: std::sync::Arc::new(|_| {}),
    })?;
    std::future::pending().await
}
