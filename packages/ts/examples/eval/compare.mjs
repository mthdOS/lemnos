import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { postgresStreams } from "@mthd/parade";
import { Pool } from "pg";
import { z } from "zod";
import { campaign, plan, report } from "./campaign.mjs";

// Every process uses the same manifest and a trusted module with solve() and grade().
const [role, manifest, adapter] = process.argv.slice(2);
if (
  !["submit", "work"].includes(role) ||
  !manifest ||
  !adapter ||
  !process.env.PARADE_POSTGRES_URL
) {
  throw new Error("Set PARADE_POSTGRES_URL and pass: submit|work manifest.json runner.mjs");
}
const count = z.number().int().positive();
const name = z.string().min(1);
const config = z
  .object({
    runId: name,
    builds: z.tuple([name, name]),
    issues: z.array(name).min(1),
    repeats: count,
    budget: count,
    solvers: count,
    graders: count,
    concurrency: count,
    stepTimeoutMs: count,
  })
  .parse(JSON.parse(await readFile(manifest, "utf8")));
const runner = await import(pathToFileURL(resolve(adapter)));
if (typeof runner.solve !== "function" || typeof runner.grade !== "function") {
  throw new Error("Runner must export solve and grade");
}
const pool = new Pool({ connectionString: process.env.PARADE_POSTGRES_URL, allowExitOnIdle: true });
const streams = postgresStreams({ pool });
const { swarm, evaluate } = campaign(streams, runner, {
  solvers: { calls: config.solvers },
  graders: { calls: config.graders },
});

if (role === "work") {
  const worker = swarm.work({
    concurrency: config.concurrency,
    stepTimeoutMs: config.stepTimeoutMs,
  });
  process.once("SIGTERM", () => worker.stop());
} else {
  const input = plan(config.issues, config.builds, config.repeats);
  const run = await swarm.start(evaluate, {
    runId: config.runId,
    principalId: "ci",
    input,
    budget: config.budget,
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  const summary = report(outcome.result, config.builds);
  console.log(JSON.stringify({ summary, spent: outcome.spent, trials: outcome.result }));
  if (summary.incomplete) process.exitCode = 1;
}
