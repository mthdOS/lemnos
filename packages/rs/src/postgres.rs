//! Runs the queries that the rules in `packages/blood/postgres` ask for.

use std::time::Duration;

use sqlx::{AssertSqlSafe, PgPool, Row as _, postgres::PgRow};
use tokio::time::timeout;

use crate::Error;

pub(crate) async fn query(
    pool: &PgPool,
    text: String,
    values: Vec<Option<String>>,
    limit_ms: f64,
) -> Result<Vec<PgRow>, Error> {
    // The text comes from the rules, and everything that callers send is in the values.
    let mut query = sqlx::query(AssertSqlSafe(text));
    for value in values {
        query = query.bind(value);
    }
    let answer = timeout(millis(limit_ms), query.fetch_all(pool)).await;
    Ok(answer
        .map_err(|_| format!("Postgres did not answer within {} seconds.", limit_ms / 1000.0))??)
}

/// The code that Postgres gave the error, if it is one of its own.
pub(crate) fn code(error: &Error) -> Option<String> {
    let error = error.downcast_ref::<sqlx::Error>()?.as_database_error()?;
    Some(error.code()?.into_owned())
}

/// `None` also when the query does not return this column.
pub(crate) fn optional<'r, Column>(row: &'r PgRow, name: &str) -> Option<Column>
where
    Column: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    row.try_get(name).ok()
}

pub(crate) fn millis(ms: f64) -> Duration {
    Duration::from_secs_f64(ms / 1000.0)
}
