//! One half of `packages/ts/tests/store/rust.test.ts`: sends the same requests as TypeScript, at
//! the same moment and through the same table. Says `ready`, waits for a line, and prints how each
//! request ended.

use std::{env, fs::OpenOptions, io::Write, time::Duration};

use parade::{ActionError, Capability, Context, Error, Parade, Request, Store};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

#[tokio::main]
async fn main() -> Result<(), Error> {
    let [url, schema, log, inputs]: [String; 4] =
        env::args().skip(1).collect::<Vec<_>>().try_into().map_err(|_| "four arguments")?;
    let options = url.parse::<PgConnectOptions>()?.options([("search_path", schema)]);
    let pool = PgPoolOptions::new().max_connections(8).connect_with(options).await?;
    let parade = Parade::builder().store(Store::postgres(pool)).build()?;

    let action = Capability::builder("race")
        .authorize(|_: Request<Value>| async { true })
        .execute(move |input: Value, context: Context| {
            let log = log.clone();
            async move {
                let line = format!("{} rust\n", context.idempotency_key);
                OpenOptions::new().append(true).open(log)?.write_all(line.as_bytes())?;
                tokio::time::sleep(Duration::from_millis(20)).await;
                match input["fails"].as_bool() {
                    Some(true) => Err(ActionError::known("card declined")),
                    _ => Ok(input),
                }
            }
        })
        .build()?;

    println!("ready");
    std::io::stdin().read_line(&mut String::new())?;
    let inputs: Vec<Value> = serde_json::from_str(&inputs)?;
    let outcomes = inputs.into_iter().enumerate().map(|(index, input)| {
        let request =
            Request { input, principal_id: "ana".into(), idempotency_key: format!("k{index}") };
        parade.execute(&action, request)
    });
    for outcome in futures_util::future::join_all(outcomes).await {
        let outcome = outcome?;
        let id = outcome.evidence.execution_id;
        let line = match outcome.result {
            Ok(result) => json!({ "id": id, "status": "succeeded", "result": result }),
            Err(error) => json!({ "id": id, "status": error.status, "message": error.message }),
        };
        println!("{line}");
    }
    Ok(())
}
