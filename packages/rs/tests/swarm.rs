//! What a swarm promises, seen through the public API. `packages/blood/tests/swarm` covers the
//! rules themselves.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use parade::{
    ActionError, Agent, Approved, Capability, Context, Decision, Failure, Request, RunOutcome,
    RunRequest, Status, StepOptions, Streams, Swarm, Task, TryLater, WorkerOptions,
};
use tokio::time::{sleep, timeout};

type Error = Box<dyn std::error::Error + Send + Sync>;

fn request<Input>(input: Input) -> RunRequest<Input> {
    RunRequest { run_id: "run".into(), input, principal_id: "ana".into(), budget: 100.0 }
}

fn quick() -> WorkerOptions {
    WorkerOptions { silent_after: Duration::from_millis(200), ..WorkerOptions::default() }
}

/// Counts how often it runs. Amounts from 500 need approval.
fn refund(runs: &Arc<AtomicUsize>) -> Capability<u64, String> {
    let runs = runs.clone();
    Capability::builder("payments.refund")
        .authorize(|request: Request<u64>| async move { request.principal_id == "ana" })
        .approval(|request| request.input >= 500)
        .execute(move |amount: u64, context: Context| {
            runs.fetch_add(1, SeqCst);
            async move {
                match amount {
                    0 => Err(ActionError::known("nothing to refund")),
                    1 => Err(std::io::Error::other("connection lost").into()),
                    _ => Ok(format!("{amount} for {}", context.idempotency_key)),
                }
            }
        })
        .build()
        .unwrap()
}

/// An agent that makes one refund and says how it ended.
fn clerk(runs: &Arc<AtomicUsize>) -> Agent<u64, Result<String, Status>> {
    let refund = refund(runs);
    Agent::new("clerk", move |amount: u64, task: Task| {
        let refund = refund.clone();
        async move {
            let outcome = task.act(&refund, amount).await?;
            Ok(outcome.result.map_err(|stopped| stopped.status))
        }
    })
}

async fn run_to_end<Input, Output>(
    swarm: &Swarm,
    agent: &Agent<Input, Output>,
    input: Input,
) -> RunOutcome<Output>
where
    Input: serde::Serialize,
    Output: serde::de::DeserializeOwned,
{
    let run = swarm.start(agent, request(input)).await.unwrap();
    timeout(Duration::from_secs(8), run.outcome()).await.expect("the run ends").unwrap()
}

#[tokio::test]
async fn an_agent_gathers_what_others_did() {
    let shout = Agent::new("shout", |word: String, task: Task| async move {
        Ok(task.step("shout", || async { Ok(word.to_uppercase()) }).await?)
    });
    let shouts = shout.clone();
    let lead = Agent::new("lead", move |text: String, task: Task| {
        let shout = shouts.clone();
        async move {
            let words: Vec<String> = text.split(' ').map(String::from).collect();
            let loud = task.delegate(&shout, words).await?;
            Ok(loud.into_iter().collect::<Result<Vec<String>, Failure>>()?.join(" "))
        }
    });
    let swarm = Swarm::builder(Streams::memory()).agent(&lead).agent(&shout).build().unwrap();
    let worker = swarm.work(quick()).unwrap();
    let outcome = run_to_end(&swarm, &lead, "one two three".into()).await;
    assert_eq!(outcome.result.unwrap(), "ONE TWO THREE");
    assert_eq!(outcome.spent, 6.0);
    worker.stop().await;
}

#[tokio::test]
async fn a_limit_lets_one_task_at_a_time_have_a_key() {
    let editing = Arc::new(Mutex::new((0, 0)));
    let seen = editing.clone();
    let edit = Agent::new("edit", move |_: String, task: Task| {
        let editing = seen.clone();
        async move {
            let work = task.step("edit", || async {
                let now = {
                    let mut editing = editing.lock().unwrap();
                    editing.0 += 1;
                    editing.0
                };
                sleep(Duration::from_millis(5)).await;
                let mut editing = editing.lock().unwrap();
                editing.0 -= 1;
                editing.1 = now.max(editing.1);
                Ok(())
            });
            Ok(work.await?)
        }
    })
    .needs(|file| vec![format!("file:{file}")]);
    let edits = edit.clone();
    let lead = Agent::new("lead", move |files: Vec<String>, task: Task| {
        let edit = edits.clone();
        async move { Ok(task.delegate(&edit, files).await?.into_iter().filter(Result::is_ok).count()) }
    });
    let builder = Swarm::builder(Streams::memory()).agent(&lead).agent(&edit);
    let swarm = builder.limit("file", 1).build().unwrap();
    let workers = [swarm.work(quick()).unwrap(), swarm.work(quick()).unwrap()];
    let outcome = run_to_end(&swarm, &lead, vec!["same".to_string(); 6]).await;
    assert_eq!(outcome.result.unwrap(), 6);
    assert_eq!(editing.lock().unwrap().1, 1);
    // A run whose first task needs a place gets it back from the run before.
    let next = RunRequest { run_id: "next".into(), ..request("same".to_string()) };
    let run = swarm.start(&edit, next).await.unwrap();
    timeout(Duration::from_secs(8), run.outcome()).await.expect("the run ends").unwrap();
    for worker in workers {
        worker.stop().await;
    }
}

#[tokio::test]
async fn a_limit_for_calls_counts_them_over_all_workers() {
    let calling = Arc::new(Mutex::new((0, 0)));
    let seen = calling.clone();
    let label = Agent::new("label", move |_: u32, task: Task| {
        let calling = seen.clone();
        async move {
            let options = StepOptions { needs: vec!["model".into()], ..StepOptions::default() };
            let work = task.step_with("label", options, || async {
                {
                    let mut calling = calling.lock().unwrap();
                    calling.0 += 1;
                    calling.1 = calling.0.max(calling.1);
                }
                sleep(Duration::from_millis(5)).await;
                calling.lock().unwrap().0 -= 1;
                Ok(())
            });
            Ok(work.await?)
        }
    });
    let labels = label.clone();
    let lead = Agent::new("lead", move |documents: Vec<u32>, task: Task| {
        let label = labels.clone();
        async move {
            Ok(task.delegate(&label, documents).await?.into_iter().filter(Result::is_ok).count())
        }
    });
    let builder = Swarm::builder(Streams::memory()).agent(&lead).agent(&label);
    let swarm = builder.call_limit("model", 2).calls_per_second("model", 50.0).build().unwrap();
    let workers = [swarm.work(quick()).unwrap(), swarm.work(quick()).unwrap()];
    let started = std::time::Instant::now();
    let outcome = run_to_end(&swarm, &lead, (0..20).collect()).await;
    assert_eq!(outcome.result.unwrap(), 20);
    assert!(calling.lock().unwrap().1 <= 2);
    assert!(started.elapsed() > Duration::from_millis(370));

    swarm.set_call_limit("model", Some(8), None).await.unwrap();
    let more = RunRequest { run_id: "more".into(), ..request((0..40).collect()) };
    let run = swarm.start(&lead, more).await.unwrap();
    let outcome = timeout(Duration::from_secs(8), run.outcome()).await.expect("the run ends");
    assert_eq!(outcome.unwrap().result.unwrap(), 40);
    assert!((3..=8).contains(&calling.lock().unwrap().1));
    assert!(swarm.set_call_limit("model", None, None).await.is_err());
    assert!(swarm.set_limit("model", 1).await.is_err());
    assert!(swarm.set_limit("other", 1).await.is_err());
    for worker in workers {
        worker.stop().await;
    }
}

#[tokio::test]
async fn limits_that_cannot_work_are_refused() {
    let mixed = Swarm::builder(Streams::memory()).limit("model", 1).call_limit("model", 1);
    assert!(mixed.build().is_err());
    assert!(Swarm::builder(Streams::memory()).calls_per_second("model", 0.0).build().is_err());
    for (name, places) in [("file", 0), ("a:b", 1), ("", 1)] {
        assert!(Swarm::builder(Streams::memory()).limit(name, places).build().is_err());
    }
    let edit = Agent::new("edit", |(): (), _| async { Ok(()) }).needs(|()| vec!["file:x".into()]);
    let swarm = Swarm::builder(Streams::memory()).agent(&edit).build().unwrap();
    let error = swarm.start(&edit, request(())).await.err().unwrap();
    assert!(error.to_string().contains("was given no limit \"file\""), "{error}");
}

#[tokio::test]
async fn a_step_that_cannot_be_done_yet_runs_again_later() {
    // After the fifth call the model answers. If the limit is 0, the first one is the last.
    for (limit, expected, spent) in [(3600, "answer", 1.0), (0, "busy", 1.0)] {
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let only = Agent::new("only", move |(): (), task: Task| {
            let calls = counted.clone();
            async move {
                let answer = task.step("ask", || async {
                    if calls.fetch_add(1, SeqCst) < 5 {
                        let later = TryLater::new("busy", Duration::from_millis(5));
                        return Err(later.for_at_most(Duration::from_secs(limit)).into());
                    }
                    Ok("answer".to_string())
                });
                Ok(answer.await.unwrap_or_else(|error| error.message))
            }
        });
        let swarm = Swarm::builder(Streams::memory()).agent(&only).build().unwrap();
        let worker = swarm.work(quick()).unwrap();
        let outcome = run_to_end(&swarm, &only, ()).await;
        assert_eq!(outcome.result.unwrap(), expected);
        assert_eq!(outcome.spent, spent);
        assert_eq!(calls.load(SeqCst), if limit == 0 { 1 } else { 6 });
        worker.stop().await;
    }
}

#[tokio::test]
async fn an_action_reports_how_it_ended() {
    for (amount, expected, unknown) in [
        (20, Ok("20 for run/0/0".to_string()), 0),
        (0, Err(Status::Failed), 0),
        (1, Err(Status::Unknown), 1),
        (700, Err(Status::Rejected), 0),
    ] {
        let agent = clerk(&Arc::default());
        let swarm = Swarm::builder(Streams::memory()).agent(&agent).build().unwrap();
        let worker = swarm.work(quick()).unwrap();
        let outcome = run_to_end(&swarm, &agent, amount).await;
        assert_eq!(outcome.result.unwrap(), expected);
        assert_eq!(outcome.unknown_actions.len(), unknown);
        worker.stop().await;
    }
}

#[tokio::test]
async fn an_approval_waits_without_a_worker() {
    let runs = Arc::default();
    let agent = clerk(&runs);
    let asked = Arc::new(Mutex::new(Vec::new()));
    let ids = asked.clone();
    let swarm = Swarm::builder(Streams::memory())
        .agent(&agent)
        .approve(move |request| {
            ids.lock().unwrap().push(request.approval_id.unwrap());
            async { Ok(Decision::Pending) }
        })
        .build()
        .unwrap();
    let first = swarm.work(quick()).unwrap();
    let run = swarm.start(&agent, request(700)).await.unwrap();
    while asked.lock().unwrap().is_empty() {
        sleep(Duration::from_millis(5)).await;
    }
    timeout(Duration::from_secs(2), first.stop()).await.expect("nothing holds the worker");

    let id = asked.lock().unwrap()[0].clone();
    assert_eq!(swarm.decide(&id, Approved::Yes).await.unwrap(), Approved::Yes);
    assert_eq!(swarm.decide(&id, Approved::No).await.unwrap(), Approved::Yes);
    assert_eq!(runs.load(SeqCst), 0);
    let second = swarm.work(quick()).unwrap();
    let outcome = timeout(Duration::from_secs(8), run.outcome()).await.unwrap().unwrap();
    assert_eq!(outcome.result.unwrap().unwrap(), "700 for run/0/0");
    assert_eq!((runs.load(SeqCst), asked.lock().unwrap().len()), (1, 1));
    second.stop().await;
}

#[tokio::test]
async fn an_approval_given_at_once_or_never() {
    for (decision, expected, times) in [
        (Decision::Approved, Ok("700 for run/0/0".to_string()), 1),
        (Decision::Rejected, Err(Status::Rejected), 0),
        (Decision::PendingFor(Duration::from_millis(100)), Err(Status::Rejected), 0),
    ] {
        let runs = Arc::default();
        let agent = clerk(&runs);
        let swarm = Swarm::builder(Streams::memory())
            .agent(&agent)
            .approve(move |_| async move { Ok(decision) })
            .build()
            .unwrap();
        let worker = swarm.work(quick()).unwrap();
        assert_eq!(run_to_end(&swarm, &agent, 700).await.result.unwrap(), expected);
        assert_eq!(runs.load(SeqCst), times);
        worker.stop().await;
    }
}

#[tokio::test]
async fn an_approved_action_that_has_begun_runs_to_its_end() {
    let (began, ended) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let counts = (began.clone(), ended.clone());
    let slow = Capability::builder("slow")
        .authorize(|_: Request<()>| async { true })
        .approval(|_| true)
        .execute(move |(): (), _: Context| {
            let (began, ended) = counts.clone();
            async move {
                began.fetch_add(1, SeqCst);
                sleep(Duration::from_millis(500)).await;
                ended.fetch_add(1, SeqCst);
                Ok::<_, ActionError>(())
            }
        })
        .build()
        .unwrap();
    let agent = Agent::new("slow", move |(): (), task: Task| {
        let slow = slow.clone();
        async move { Ok::<_, Error>(task.act(&slow, ()).await?.result.is_ok()) }
    });
    let swarm = Swarm::builder(Streams::memory())
        .agent(&agent)
        .approve(|_| async { Ok(Decision::Approved) })
        .build()
        .unwrap();
    let options = WorkerOptions { step_timeout: Duration::from_millis(100), ..quick() };
    let worker = swarm.work(options).unwrap();
    let _ = run_to_end(&swarm, &agent, ()).await;
    sleep(Duration::from_millis(600)).await;
    assert_eq!((began.load(SeqCst), ended.load(SeqCst)), (1, 1));
    worker.stop().await;
}

#[tokio::test]
async fn a_step_that_fails_is_tried_again_and_a_saved_one_is_not() {
    let counts = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    let seen = counts.clone();
    let agent = Agent::new("flaky", move |(): (), task: Task| {
        let counts = seen.clone();
        async move {
            let first = task.step("first", || async { Ok(counts[0].fetch_add(1, SeqCst)) });
            let first = first.await?;
            let second = task.step("second", || async {
                match counts[1].fetch_add(1, SeqCst) {
                    0 => Err::<usize, Error>("not yet".into()),
                    1 => panic!("not yet either"),
                    times => Ok(times),
                }
            });
            Ok((first, second.await?))
        }
    });
    let swarm = Swarm::builder(Streams::memory()).agent(&agent).build().unwrap();
    let worker = swarm.work(quick()).unwrap();
    assert_eq!(run_to_end(&swarm, &agent, ()).await.result.unwrap(), (0, 2));
    assert_eq!(counts[0].load(SeqCst), 1);
    worker.stop().await;
}

#[tokio::test]
async fn a_step_that_takes_too_long_is_stopped() {
    let tries = Arc::new(AtomicUsize::new(0));
    let seen = tries.clone();
    let agent = Agent::new("slow", move |(): (), task: Task| {
        let tries = seen.clone();
        async move {
            let wait = task.step("wait", || async {
                if tries.fetch_add(1, SeqCst) == 0 {
                    sleep(Duration::from_secs(60)).await;
                }
                Ok(())
            });
            Ok(wait.await?)
        }
    });
    let swarm = Swarm::builder(Streams::memory()).agent(&agent).build().unwrap();
    let options = WorkerOptions { step_timeout: Duration::from_millis(100), ..quick() };
    let worker = swarm.work(options).unwrap();
    run_to_end(&swarm, &agent, ()).await.result.unwrap();
    assert_eq!(tries.load(SeqCst), 2);
    worker.stop().await;
}

#[tokio::test]
async fn a_run_starts_once() {
    let agent = clerk(&Arc::default());
    let swarm = Swarm::builder(Streams::memory()).agent(&agent).build().unwrap();
    swarm.start(&agent, request(20)).await.unwrap();
    swarm.start(&agent, request(20)).await.unwrap();
    let error = swarm.start(&agent, request(30)).await.err().unwrap();
    assert_eq!(error.to_string(), "Run \"run\" was already started with a different request.");
    assert!(swarm.decide("other/0/0/x", Approved::Yes).await.is_err());
}

/// Set `PARADE_URSULA_URL` to a running server, for example `http://127.0.0.1:4437`.
#[tokio::test]
async fn a_run_on_ursula() {
    let Ok(url) = std::env::var("PARADE_URSULA_URL") else { return };
    let agent = clerk(&Arc::default());
    let bucket = format!("parade-test-{}", std::process::id());
    let ursula = parade::Ursula::new(url, bucket).unwrap();
    let swarm = Swarm::builder(ursula).agent(&agent).build().unwrap();
    let worker = swarm.work(WorkerOptions::default()).unwrap();
    let outcome = run_to_end(&swarm, &agent, 20).await;
    assert_eq!(outcome.result.unwrap().unwrap(), "20 for run/0/0");
    worker.stop().await;
}

/// A run named like the list of runs must not be confused with it, and `stop` leaves nothing.
#[tokio::test]
async fn stop_leaves_nothing_behind() {
    for name in ["run", "runs"] {
        let agent = clerk(&Arc::default());
        let swarm = Swarm::builder(Streams::memory()).agent(&agent).build().unwrap();
        let held = Arc::new(());
        let holds = held.clone();
        let on_error = Arc::new(move |_| drop(holds.clone()));
        let worker = swarm.work(WorkerOptions { on_error, ..quick() }).unwrap();
        let request = RunRequest { run_id: name.into(), ..request(20) };
        swarm.start(&agent, request).await.unwrap().outcome().await.unwrap();
        worker.stop().await;
        sleep(Duration::from_millis(1_500)).await;
        assert_eq!(Arc::strong_count(&held), 1, "after a run named {name}");
    }
}

/// As from a later version of Parade. Needs a server, because memory streams cannot be written
/// from outside.
#[tokio::test]
async fn a_line_it_cannot_read_stops_only_that_run() {
    let Ok(url) = std::env::var("PARADE_URSULA_URL") else { return };
    let agent = clerk(&Arc::default());
    let bucket = format!("parade-lines-{}", std::process::id());
    let swarm =
        Swarm::builder(parade::Ursula::new(&url, &bucket).unwrap()).agent(&agent).build().unwrap();
    let odd = RunRequest { run_id: "odd".into(), ..request(20) };
    swarm.start(&agent, odd).await.unwrap();
    let line = r#"[{"type":"from-later","op":"x"}]"#;
    let post = reqwest::Client::new().post(format!("{url}/{bucket}/run-odd")).body(line);
    let answer = post.header("content-type", "application/json").send().await.unwrap();
    assert!(answer.status().is_success());

    let problems = Arc::new(Mutex::new(Vec::new()));
    let seen = problems.clone();
    let on_error = Arc::new(move |error: Failure| seen.lock().unwrap().push(error.name));
    let worker = swarm.work(WorkerOptions { on_error, ..WorkerOptions::default() }).unwrap();
    run_to_end(&swarm, &agent, 20).await.result.unwrap().unwrap();
    assert_eq!(*problems.lock().unwrap(), ["UnreadableStreamError"]);
    timeout(Duration::from_secs(5), worker.stop()).await.unwrap();
}
