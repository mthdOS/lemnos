import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { memoryStreams, postgresStreams } from "@mthd/parade";
import { migration } from "./express/agents.mjs";

const { values } = parseArgs({ options: { crash: { type: "boolean" }, out: { type: "string" } } });
const apps = JSON.parse(readFileSync(new URL("./express/routes.json", import.meta.url), "utf8"));
const folder = values.out ?? mkdtempSync(join(tmpdir(), "parade-routes-"));
if (values.out !== undefined) mkdirSync(folder);
const schema = "routes_" + randomUUID().replaceAll("-", "");
let pool;
let worker;
let child;
try {
  if (values.crash) {
    const url = process.env.PARADE_POSTGRES_URL;
    if (!url) throw new Error("Set PARADE_POSTGRES_URL for --crash.");
    const { Pool } = await import("pg");
    const { TABLES } = await import("./backfill/streams.ts");
    // The worker can finish stream writes after stop() resolves. Let idle clients release Node.
    pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema}`,
      allowExitOnIdle: true,
    });
    await pool.query(`create schema ${schema}; ${TABLES}`);
  }
  const streams = pool ? postgresStreams({ pool }) : memoryStreams();
  const { lead, swarm } = migration(streams, folder);
  const job = { runId: "express-5", principalId: "platform", budget: 20, input: apps };
  const run = await swarm.start(lead, job);
  if (pool) {
    child = fork(new URL("./express/worker.mjs", import.meta.url), [schema, folder]);
    const [, signal] = await once(child, "exit", { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, "SIGKILL");
    console.log("Worker 1: SIGKILL during Express 5 probe");
  }
  worker = swarm.work({ concurrency: 4, silentAfterMs: 6000 });
  const outcome = await run.outcome({ signal: AbortSignal.timeout(30000) });
  if (outcome.status === "failed") throw outcome.error;
  assert.deepEqual(outcome.unknownActions, []);
  const staged = [];
  for (const [i, result] of outcome.result.entries()) {
    if (result.status === "failed") throw result.error;
    const { service } = apps[i];
    const { route, changes } = result.result;
    if (route) {
      const file = service + ".json";
      assert.deepEqual(JSON.parse(readFileSync(join(folder, file), "utf8")), { service, route });
      staged.push(file);
    }
    console.log(`${service}: ${[...changes, route ? "staged " + route : "review"].join(" | ")}`);
  }
  assert.deepEqual(readdirSync(folder).sort(), ["events", ...staged].sort());
  const events = readFileSync(join(folder, "events"), "utf8").trim().split("\n");
  const count = (version) => events.filter((event) => event.endsWith(version)).length;
  console.log(
    `Baselines: ${count("v4")} | Candidates: ${count("v5")} | Budget: ${outcome.spent}/20`,
  );
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  await worker?.stop();
  if (values.out === undefined) rmSync(folder, { recursive: true, force: true });
}
