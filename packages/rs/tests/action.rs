//! The guarantees of one action, seen through the public API.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use parade::{ActionError, Capability, Context, Decision, Parade, Request, Status};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Serialize, Deserialize)]
struct Refund {
    amount: u64,
}

fn request(key: &str, amount: u64) -> Request<Refund> {
    Request { input: Refund { amount }, principal_id: "ana".into(), idempotency_key: key.into() }
}

/// A refund that counts how often it ran, and needs approval from 500 up.
fn refund(runs: &Arc<AtomicUsize>) -> Capability<Refund, String> {
    let runs = runs.clone();
    Capability::builder("payments.refund")
        .authorize(|request: Request<Refund>| async move { request.input.amount < 1_000 })
        .approval(|request| request.input.amount >= 500)
        .execute(move |input: Refund, context: Context| {
            let runs = runs.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                runs.fetch_add(1, SeqCst);
                Ok(format!("{} for {}", input.amount, context.idempotency_key))
            }
        })
        .build()
        .unwrap()
}

fn status<Output>(outcome: parade::Outcome<Output>) -> Option<Status> {
    outcome.result.err().map(|stopped| stopped.status)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repeated_request_runs_once_and_sees_the_first_result() {
    let runs = Arc::default();
    let (parade, refund) = (Parade::builder().build().unwrap(), refund(&runs));

    let repeats = (0..50).map(|_| parade.execute(&refund, request("k", 5)));
    for outcome in futures_util::future::join_all(repeats).await {
        assert_eq!(outcome.unwrap().result.unwrap(), "5 for k");
    }

    assert_eq!(runs.load(SeqCst), 1);
    let changed = parade.execute(&refund, request("k", 6)).await.unwrap();
    assert_eq!(status(changed), Some(Status::Failed));
}

#[tokio::test]
async fn nothing_runs_without_authorization_and_approval() {
    let runs = Arc::default();
    let refund = refund(&runs);
    let without = Parade::builder().build().unwrap();
    let rejecting = Parade::builder().approve(|_| async { Ok(Decision::Rejected) }).build();
    let failing = Parade::builder().approve(|_| async { Err("no answer".into()) }).build();

    let denied = without.execute(&refund, request("a", 1_000)).await.unwrap();
    assert_eq!(status(denied), Some(Status::Denied));
    for parade in [without, rejecting.unwrap(), failing.unwrap()] {
        let outcome = parade.execute(&refund, request("b", 500)).await.unwrap();
        assert_eq!(status(outcome), Some(Status::Rejected));
    }
    assert_eq!(runs.load(SeqCst), 0);

    let approving = Parade::builder().approve(|_| async { Ok(Decision::Approved) }).build();
    let outcome = approving.unwrap().execute(&refund, request("b", 500)).await.unwrap();
    assert!(outcome.result.is_ok());
}

#[tokio::test]
async fn an_error_is_unknown_unless_the_application_knows_better() {
    type Fail = fn() -> Result<String, ActionError>;
    let failing = |fail: Fail| {
        Capability::builder("x")
            .authorize(|_: Request<Refund>| async { true })
            .execute(move |_, _| async move { fail() })
            .build()
            .unwrap()
    };
    let parade = Parade::builder().build().unwrap();
    let cases: [(&str, Fail, Status); 3] = [
        ("error", || Ok(std::fs::read_to_string("/missing")?), Status::Unknown),
        ("panic", || panic!("boom"), Status::Unknown),
        ("known", || Err(ActionError::known("card declined")), Status::Failed),
    ];
    for (key, fail, expected) in cases {
        for _repeat in 0..2 {
            let outcome = parade.execute(&failing(fail), request(key, 1)).await.unwrap();
            assert_eq!(status(outcome), Some(expected), "{key}");
        }
    }
}

#[tokio::test]
async fn an_action_that_began_finishes_after_its_caller_left() {
    let runs = Arc::default();
    let (parade, refund) = (Parade::builder().build().unwrap(), refund(&runs));

    let impatient = parade.execute(&refund, request("k", 5));
    assert!(tokio::time::timeout(Duration::from_millis(10), impatient).await.is_err());

    let repeat = parade.execute(&refund, request("k", 5)).await.unwrap();
    assert_eq!(repeat.result.unwrap(), "5 for k");
    assert_eq!(runs.load(SeqCst), 1);
}

#[tokio::test]
async fn a_blank_principal_is_refused() {
    let parade = Parade::builder().build().unwrap();
    let blank = Request { principal_id: " ".into(), ..request("k", 5) };
    assert!(parade.execute(&refund(&Arc::default()), blank).await.is_err());
}

/// The TypeScript tests check the same file, so both languages recognize the same request.
#[tokio::test]
async fn inputs_are_spelled_as_in_typescript() {
    let echo = Capability::builder("x")
        .authorize(|_: Request<Value>| async { true })
        .execute(|_, _| async { Ok(()) })
        .build()
        .unwrap();
    let cases = include_str!("../../blood/tests/spelling.json");
    let cases: Vec<(Value, String)> = serde_json::from_str(cases).unwrap();
    for (index, (input, spelled)) in cases.into_iter().enumerate() {
        let request =
            Request { input, principal_id: "ana".into(), idempotency_key: index.to_string() };
        let outcome = Parade::builder().build().unwrap().execute(&echo, request).await.unwrap();
        assert_eq!(outcome.evidence.input_fingerprint, format!("x:{spelled}"));
    }
}
