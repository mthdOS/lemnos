//! Requests and swarms in Postgres, seen through the public API. The tests need a server, and are
//! skipped without `PARADE_POSTGRES_URL`. `packages/blood/tests/postgres` covers the rules.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use parade::{
    ActionError, Agent, Capability, Outcome, Parade, Request, RunRequest, Status, Store, Streams,
    Swarm, Task, WorkerOptions,
};
use sqlx::{
    AssertSqlSafe, PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use tokio::time::{sleep, timeout};

/// A schema of its own, with the tables from docs/api.md.
struct Database {
    pool: PgPool,
    schema: String,
}

impl Database {
    async fn create() -> Option<Self> {
        let url = std::env::var("PARADE_POSTGRES_URL").ok()?;
        let schema = format!("parade_test_{}", uuid::Uuid::new_v4().simple());
        let options = url.parse::<PgConnectOptions>().unwrap();
        let options = options.options([("search_path", &schema)]);
        let pool = PgPoolOptions::new().max_connections(4).connect_with(options).await.unwrap();
        let docs = include_str!("../../../docs/api.md");
        let database = Self { pool, schema };
        database.run(&format!("create schema {}", database.schema)).await;
        for table in docs.split("create table parade_").skip(1) {
            let table = &table[..=table.find(';').unwrap()];
            database.run(&format!("create table parade_{table}")).await;
        }
        Some(database)
    }

    async fn run(&self, sql: &str) {
        sqlx::raw_sql(AssertSqlSafe(sql)).execute(&self.pool).await.unwrap();
    }

    /// What another process would build.
    fn parade(&self) -> Parade {
        Parade::builder().store(Store::postgres(self.pool.clone())).build().unwrap()
    }

    async fn drop(self) {
        self.run(&format!("drop schema {} cascade", self.schema)).await;
    }
}

/// Waits this many milliseconds, and counts how often it runs. An odd amount fails.
fn refund(runs: &Arc<AtomicUsize>, ms: u64) -> Capability<u64, String> {
    let runs = runs.clone();
    Capability::builder("payments.refund")
        .authorize(|_: Request<u64>| async { true })
        .execute(move |amount: u64, _| {
            runs.fetch_add(1, SeqCst);
            async move {
                sleep(Duration::from_millis(ms)).await;
                match amount % 2 {
                    0 => Ok(format!("re_{amount}")),
                    _ => Err(ActionError::known("card declined")),
                }
            }
        })
        .build()
        .unwrap()
}

fn request(key: &str, input: u64) -> Request<u64> {
    Request { input, principal_id: "ana".into(), idempotency_key: key.into() }
}

fn stopped<Output>(outcome: Outcome<Output>) -> (Status, String) {
    let stopped = outcome.result.err().expect("the action did not succeed");
    (stopped.status, stopped.message)
}

#[tokio::test(flavor = "multi_thread")]
async fn processes_that_ask_at_once_run_an_action_once() {
    let Some(database) = Database::create().await else { return };
    let (runs, parades) = (Arc::default(), [(); 4].map(|()| database.parade()));
    let refund = refund(&runs, 50);

    let repeats = (0..80).map(|n| parades[n % 4].execute(&refund, request("k", 4)));
    let outcomes = futures_util::future::join_all(repeats).await;
    let first = outcomes[0].as_ref().unwrap().evidence.clone();
    for outcome in outcomes {
        let outcome = outcome.unwrap();
        assert_eq!((outcome.result.unwrap(), outcome.evidence), ("re_4".into(), first.clone()));
    }

    let changed = database.parade().execute(&refund, request("k", 6)).await.unwrap();
    assert_eq!(stopped(changed).0, Status::Failed);
    assert_eq!(runs.load(SeqCst), 1);
    database.drop().await;
}

#[tokio::test]
async fn a_repeat_gets_the_saved_error() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    for _repeat in 0..2 {
        let outcome = database.parade().execute(&refund(&runs, 0), request("k", 5)).await.unwrap();
        assert_eq!(stopped(outcome), (Status::Failed, "card declined".into()));
    }
    assert_eq!(runs.load(SeqCst), 1);
    database.drop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_silent_process_leaves_an_unknown_outcome_until_it_saves_its_own() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let (slow, other) = (database.parade(), database.parade());
    let action = refund(&runs, 1_500);
    let first = tokio::spawn({
        let action = action.clone();
        async move { slow.execute(&action, request("k", 4)).await }
    });
    sleep(Duration::from_millis(300)).await;

    let waiting = other.execute(&action, request("k", 4));
    assert!(timeout(Duration::from_millis(200), waiting).await.is_err());
    database.run("update parade_executions set alive_until = now() - interval '1 second'").await;
    let (status, message) = stopped(other.execute(&action, request("k", 4)).await.unwrap());
    assert_eq!(status, Status::Unknown);
    assert!(message.contains("may have happened"), "{message}");

    assert_eq!(first.await.unwrap().unwrap().result.unwrap(), "re_4");
    let repeat = other.execute(&action, request("k", 4)).await.unwrap();
    assert_eq!(repeat.result.unwrap(), "re_4");
    assert_eq!(runs.load(SeqCst), 1);
    database.drop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_long_action_says_that_it_still_runs() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let parade = database.parade();
    let action = refund(&runs, 11_000);
    let long = tokio::spawn(async move { parade.execute(&action, request("k", 4)).await });
    sleep(Duration::from_secs(1)).await;
    database.run("update parade_executions set alive_until = now() + interval '1 second'").await;
    sleep(Duration::from_millis(9_500)).await;

    let left = "select (alive_until > now() + interval '25 seconds') from parade_executions";
    let is_alive: bool = sqlx::query_scalar(left).fetch_one(&database.pool).await.unwrap();
    assert!(is_alive);
    assert!(long.await.unwrap().unwrap().result.is_ok());
    database.drop().await;
}

#[tokio::test]
async fn an_answer_that_a_person_saved_counts() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let action = refund(&runs, 0);
    let _ = database.parade().execute(&action, request("k", 5)).await.unwrap();

    database.run("update parade_executions set status = 'succeeded', value = '\"re_9\"'").await;
    let settled = database.parade().execute(&action, request("k", 5)).await.unwrap();
    assert_eq!(settled.result.unwrap(), "re_9");
    database.run("update parade_executions set status = 'failed', value = null").await;
    let settled = database.parade().execute(&action, request("k", 5)).await.unwrap();
    assert_eq!(stopped(settled), (Status::Failed, "No error was saved.".into()));
    database.run("update parade_executions set status = 'succeeded', value = 'broken'").await;
    let broken = database.parade().execute(&action, request("k", 5)).await.unwrap();
    assert_eq!(stopped(broken).0, Status::Unknown);
    database.drop().await;
}

#[tokio::test]
async fn nothing_runs_when_the_claim_cannot_be_saved() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let odd = Request { principal_id: "a\0".into(), ..request("k", 4) };
    assert!(database.parade().execute(&refund(&runs, 0), odd).await.is_err());
    database.run("alter table parade_executions rename to moved").await;
    assert!(database.parade().execute(&refund(&runs, 0), request("k", 4)).await.is_err());
    assert_eq!(runs.load(SeqCst), 0);
    database.drop().await;
}

/// A trigger makes the first claim wait, and by then its connection is gone.
#[tokio::test(flavor = "multi_thread")]
async fn a_claim_survives_a_lost_connection() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    database
        .run(
            "create function hold() returns trigger language plpgsql as
               $$ begin perform pg_sleep(0.5); return new; end $$;
             create trigger hold before insert on parade_executions
               for each row execute function hold()",
        )
        .await;
    let (parade, action) = (database.parade(), refund(&runs, 0));
    let running = tokio::spawn(async move { parade.execute(&action, request("k", 4)).await });
    sleep(Duration::from_millis(250)).await;
    database
        .run(
            "select pg_terminate_backend(pid) from pg_stat_activity
             where query like '%insert into parade_executions%' and wait_event = 'PgSleep'
               and pid <> pg_backend_pid()",
        )
        .await;
    assert_eq!(running.await.unwrap().unwrap().result.unwrap(), "re_4");
    assert_eq!(runs.load(SeqCst), 1);
    database.drop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_outcome_survives_a_short_outage() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let parade = database.parade();
    let action = refund(&runs, 300);
    let running = tokio::spawn(async move { parade.execute(&action, request("k", 4)).await });
    sleep(Duration::from_millis(150)).await;
    database.run("alter table parade_executions rename to moved").await;
    sleep(Duration::from_millis(1_000)).await;
    database.run("alter table moved rename to parade_executions").await;

    assert_eq!(running.await.unwrap().unwrap().result.unwrap(), "re_4");
    let repeat = database.parade().execute(&refund(&runs, 0), request("k", 4)).await.unwrap();
    assert_eq!(repeat.result.unwrap(), "re_4");
    assert_eq!(runs.load(SeqCst), 1);
    database.drop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn workers_share_a_run() {
    let Some(database) = Database::create().await else { return };
    let runs = Arc::default();
    let refund = refund(&runs, 5);
    let clerk = Agent::new("clerk", move |amount: u64, task: Task| {
        let refund = refund.clone();
        async move { Ok(task.act(&refund, amount).await?.result?) }
    });
    let clerks = clerk.clone();
    let lead = Agent::new("lead", move |size: u64, task: Task| {
        let clerk = clerks.clone();
        async move {
            let drafts = task.delegate(&clerk, (0..size).map(|n| n * 2)).await?;
            Ok(drafts.into_iter().filter(Result::is_ok).count())
        }
    });
    // Each has streams of its own, like another process.
    let swarms = [(); 3].map(|()| {
        let streams = Streams::postgres(database.pool.clone());
        Swarm::builder(streams).agent(&lead).agent(&clerk).build().unwrap()
    });
    let options = || WorkerOptions { concurrency: 5, ..WorkerOptions::default() };
    let workers = [swarms[0].work(options()).unwrap(), swarms[1].work(options()).unwrap()];

    let request =
        RunRequest { run_id: "run".into(), input: 40, principal_id: "ana".into(), budget: 1_000.0 };
    let run = swarms[2].start(&lead, request).await.unwrap();
    let outcome = timeout(Duration::from_secs(20), run.outcome()).await.unwrap().unwrap();
    assert_eq!(outcome.result.unwrap(), 40);
    assert_eq!(runs.load(SeqCst), 40);
    for worker in workers {
        timeout(Duration::from_secs(5), worker.stop()).await.unwrap();
    }
    database.drop().await;
}

#[tokio::test]
async fn a_missing_table_is_reported_at_once() {
    let Some(database) = Database::create().await else { return };
    database.run("drop table parade_events").await;
    let agent = Agent::new("clerk", |_: u64, _| async { Ok(1) });
    let streams = Streams::postgres(database.pool.clone());
    let swarm = Swarm::builder(streams).agent(&agent).build().unwrap();
    let request =
        RunRequest { run_id: "run".into(), input: 1, principal_id: "ana".into(), budget: 10.0 };
    let started = timeout(Duration::from_secs(5), swarm.start(&agent, request)).await.unwrap();
    let error = started.err().expect("the run did not start").to_string();
    assert!(error.contains("parade_events"), "{error}");
    database.drop().await;
}
