/**
 * Problem: a nightly job writes and sends a report to every customer. Servers crash or are
 * replaced halfway, and no customer may get two reports, or none.
 *
 * This example starts three worker processes and kills two of them without warning. The others take
 * over from the last saved step. It needs a Postgres server:
 *
 *   docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=secret postgres:17
 *   export PARADE_POSTGRES_URL=postgres://postgres:secret@127.0.0.1:5432/postgres
 *   node examples/survive-crashes.ts
 *
 * Prints:
 *   3 workers started
 *   2 workers killed
 *   run: succeeded
 *   customers: 30
 *   reports sent: 30
 *   sent twice: 0
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { z } from "zod";
import { agent, capability, createSwarm, postgresStreams } from "../src/index.ts";

const connectionString = process.env["PARADE_POSTGRES_URL"];
if (connectionString === undefined) throw new Error("Set PARADE_POSTGRES_URL.");
// The first process makes a schema of its own, and passes the name on to its workers.
const isWorker = process.argv[2] !== undefined;
const schema = process.argv[2] ?? `parade_example_${Date.now()}`;
const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sendReport = capability({
  name: "reports.send",
  input: z.object({ customer: z.number(), text: z.string() }),
  authorize: ({ principalId }) => principalId === "nightly_job",
  // The table stands in for an email provider that ignores a key it has seen.
  execute: async ({ customer }, { idempotencyKey }) => {
    const sql = "insert into emails (key, customer) values ($1, $2) on conflict do nothing";
    await pool.query(sql, [idempotencyKey, customer]);
  },
  // That makes it safe to send again after a crash.
  recover: "repeat",
});

const writer = agent({
  name: "writer",
  input: z.object({ customer: z.number() }),
  run: async ({ customer }, task) => {
    const sales = await task.step("read the sales", async () => {
      await pause(200);
      return customer * 100;
    });
    const text = await task.step("write", async () => {
      await pause(300); // Call your model here.
      return `You sold ${sales} this week.`;
    });
    const sent = await task.act(sendReport, { customer, text });
    if (sent.status !== "succeeded") throw sent.error;
  },
});

const lead = agent({
  name: "lead",
  input: z.object({ customers: z.number() }),
  run: async ({ customers }, task) => {
    const reports = await task.delegate(
      writer,
      Array.from({ length: customers }, (_, customer) => ({ customer })),
    );
    const failed = reports.filter((report) => report.status === "failed").length;
    if (failed > 0) throw new Error(`${failed} reports failed.`);
  },
});

const swarm = createSwarm({ streams: postgresStreams({ pool }), agents: [lead, writer] });

if (isWorker) {
  // Others take over from a worker that has been silent for this long. The default is 10 seconds.
  swarm.work({ concurrency: 5, silentAfterMs: 1_500 });
} else {
  await pool.query(`
    create schema ${schema};
    create table emails (key text primary key, customer integer not null);
    create table parade_streams (
      name text primary key,
      length bigint not null
    ) with (fillfactor = 50);
    create table parade_events (
      stream text not null,
      position bigint not null,
      events text not null,
      primary key (stream, position)
    );`);
  const run = await swarm.start(lead, {
    runId: "reports-monday",
    principalId: "nightly_job",
    budget: 500,
    input: { customers: 30 },
  });
  const workers = [1, 2, 3].map(() =>
    spawn(process.execPath, [fileURLToPath(import.meta.url), schema], { stdio: "inherit" }),
  );
  try {
    console.log("3 workers started");
    const sent = async () => (await pool.query("select customer from emails")).rows;
    while ((await sent()).length === 0) await pause(50);
    for (const worker of workers.slice(0, 2)) {
      worker.kill("SIGKILL");
      await once(worker, "exit");
    }
    console.log("2 workers killed");

    const outcome = await run.outcome();
    console.log(`run: ${outcome.status}`);
    const emails = await sent();
    const customers = new Set(emails.map((email) => email.customer)).size;
    console.log(`customers: ${customers}`);
    console.log(`reports sent: ${emails.length}`);
    console.log(`sent twice: ${emails.length - customers}`);
  } finally {
    const last = workers[2]!;
    last.kill();
    if (last.exitCode === null) await once(last, "exit");
    await pool.query(`drop schema ${schema} cascade`);
    await pool.end();
  }
}
