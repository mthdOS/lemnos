import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStreams, postgresStreams } from "@mthd/parade";
import { campaign, plan, report } from "./campaign.mjs";
import { answers, fixture } from "./fixture.mjs";

const [mode = "normal", schema = "eval_" + randomUUID().replaceAll("-", ""), sharedLog] =
  process.argv.slice(2);
if (!["normal", "outage", "crash", "worker"].includes(mode)) throw new Error("Unknown mode");
const limits = { solvers: { calls: 4 }, graders: { calls: 2 } };
let streams = memoryStreams();
if (mode === "crash" || mode === "worker") {
  const url = process.env.PARADE_POSTGRES_URL;
  if (!url) throw new Error("Set PARADE_POSTGRES_URL to a disposable database.");
  const { Pool } = await import("pg");
  const { TABLES } = await import("../backfill/streams.ts");
  if (!/^eval_[0-9a-f]{32}$/.test(schema)) throw new Error("Invalid schema");
  const pool = new Pool({
    connectionString: url,
    options: `-c search_path=${schema}`,
    allowExitOnIdle: true,
  });
  if (mode === "crash") await pool.query(`create schema ${schema}; ${TABLES}`);
  streams = postgresStreams({ pool });
}

if (mode === "worker") {
  const { swarm } = campaign(streams, fixture(sharedLog, "crash"), limits);
  swarm.work({ concurrency: 1, silentAfterMs: 6000 });
} else {
  const dir = mkdtempSync(join(tmpdir(), "parade-eval-"));
  try {
    await run(join(dir, "attempts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function run(log) {
  const builds = ["stable", "next"];
  const input = plan(Object.keys(answers), builds, 3);
  const { swarm, evaluate } = campaign(
    streams,
    fixture(log, mode === "outage" ? mode : undefined),
    limits,
  );
  const job = { runId: "comparison", input, principalId: "ci", budget: 48 };
  const first = await swarm.start(evaluate, job);
  if (mode === "crash") {
    const child = fork(new URL(import.meta.url), ["worker", schema, log]);
    try {
      const [, signal] = await once(child, "exit", { signal: AbortSignal.timeout(20000) });
      assert.equal(signal, "SIGKILL");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
  const worker = swarm.work({ concurrency: 6, silentAfterMs: 6000 });
  try {
    const duplicate = await swarm.start(evaluate, job);
    const options = { signal: AbortSignal.timeout(40000) };
    const result = await first.outcome(options);
    assert.deepEqual(await duplicate.outcome(options), result);
    if (result.status === "failed") throw result.error;
    const score = report(result.result, builds);
    if (score.incomplete) {
      console.log(`Incomplete: ${score.incomplete.length} ungraded trial(s). Scores withheld.`);
    } else {
      console.log(
        `stable ${score.before}/${score.perBuild} | next ${score.after}/${score.perBuild}`,
      );
      for (const row of score.regressions)
        console.log(`Review ${row.issue}: ${row.before}/3 -> ${row.after}/3`);
    }
    const attempts = readFileSync(log, "utf8").trim().split("\n");
    const solves = attempts.filter((line) => line.startsWith("solve "));
    assert.equal(new Set(solves).size, input.length);
    assert.equal(solves.length, input.length);
    console.log(
      `Solves: ${solves.length} | Grades: ${attempts.length - solves.length} | Budget: ${result.spent}/48`,
    );
  } finally {
    await worker.stop();
  }
}
