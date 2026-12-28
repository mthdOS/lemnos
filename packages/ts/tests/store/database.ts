import { readFileSync } from "node:fs";
import { Pool } from "pg";

/** Set to a Postgres server, for example postgres://postgres:secret@127.0.0.1:5432/postgres. */
export const postgresUrl = process.env["PARADE_POSTGRES_URL"];

/** A schema of its own with the table from docs/api.md, so that the documented SQL is what runs. */
export async function createDatabase() {
  const schema = `parade_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const options = `-c search_path=${schema}`;
  const connect = () => new Pool({ connectionString: postgresUrl, options, max: 4 });
  const pool = connect();
  const docs = readFileSync(new URL("../../../../docs/api.md", import.meta.url), "utf8");
  await pool.query(`create schema ${schema}`);
  await pool.query(/create table parade_executions[^;]*;/.exec(docs)![0]);
  return {
    pool,
    schema,
    connect,
    async drop() {
      await pool.query(`drop schema ${schema} cascade`);
      await pool.end();
    },
  };
}
