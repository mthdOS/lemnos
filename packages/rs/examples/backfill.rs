//! A Rust worker for the swarm of `packages/ts/examples/backfill`. It converts partitions, and
//! carries on with one that a TypeScript worker began: the names of the agent, its steps and its
//! action are the same, and so is their JSON.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};

use parade::{
    Agent, Capability, Context, Error, Request, Streams, Swarm, Task, Ursula, WorkerOptions,
};
use serde::{Deserialize, Serialize};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

const SIZE: usize = 3;

#[derive(Serialize, Deserialize)]
struct Partition {
    partition: usize,
}

#[derive(Serialize, Deserialize)]
struct Order {
    id: u32,
    amount: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Converted {
    id: u32,
    cents: u32,
}

#[derive(Clone, Serialize, Deserialize)]
struct Written {
    partition: usize,
    rows: Vec<Converted>,
}

/// Notes that a piece of work ran, in the file that the TypeScript workers use too.
fn ran(folder: &Path, work: &str) -> Result<(), Error> {
    let mut log = OpenOptions::new().append(true).open(folder.join("log.txt"))?;
    Ok(log.write_all(format!("{work}\n").as_bytes())?)
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    let [url, space, folder]: [String; 3] = std::env::args()
        .skip(1)
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| "Pass the server, the space and the folder.")?;
    let folder = PathBuf::from(folder);

    let target = folder.clone();
    let write = Capability::builder("partitions.write")
        .authorize(|request: Request<Written>| async move { request.principal_id == "backfill" })
        .execute(move |written: Written, _: Context| {
            let folder = target.clone();
            async move {
                let file = folder.join(format!("cents-{}.json", written.partition));
                fs::write(file, serde_json::to_vec(&written.rows)?)?;
                Ok(ran(&folder, "write")?)
            }
        })
        .recover_by_repeating()
        .build()?;

    let converter =
        Agent::new("converter", move |Partition { partition }: Partition, task: Task| {
            let (folder, write) = (folder.clone(), write.clone());
            async move {
                let read = task.step("read", || async {
                    ran(&folder, "read")?;
                    let orders: Vec<Order> =
                        serde_json::from_slice(&fs::read(folder.join("orders.json"))?)?;
                    Ok(orders.into_iter().skip(partition * SIZE).take(SIZE).collect::<Vec<_>>())
                });
                let orders = read.await?;
                let convert = task.step("convert", || async {
                    ran(&folder, "convert")?;
                    let cents = orders.iter().map(|Order { id, amount }| {
                        let cents = (amount.parse::<f64>()? * 100.0).round() as u32;
                        Ok(Converted { id: *id, cents })
                    });
                    cents.collect::<Result<Vec<_>, Error>>()
                });
                let rows = convert.await?;
                task.act(&write, Written { partition, rows }).await?.result?;
                Ok(())
            }
        });

    let streams: Streams = if url.starts_with("postgres") {
        let options = url.parse::<PgConnectOptions>()?.options([("search_path", &space)]);
        Streams::postgres(PgPoolOptions::new().connect_lazy_with(options))
    } else {
        Ursula::new(&url, &space)?.into()
    };
    let swarm = Swarm::builder(streams).agent(&converter).build()?;
    let _worker = swarm.work(WorkerOptions {
        concurrency: 4,
        // The same as in worker.ts.
        silent_after: Duration::from_secs(6),
        ..WorkerOptions::default()
    })?;
    std::future::pending().await
}
