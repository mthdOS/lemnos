import assert from "node:assert/strict";
import { memoryStreams } from "@mthd/parade";
import { campaign, plan } from "./campaign.mjs";

// Exercise the entire scheduling path. No model, test suite or wall-clock estimate.
const issues = Array.from({ length: 500 }, (_, i) => `issue-${i}`);
if (process.argv[2] === "--manifest") {
  console.log(
    JSON.stringify({
      runId: "matrix",
      issues,
      builds: ["stable", "next"],
      repeats: 3,
      budget: 9600,
      solvers: 60,
      graders: 15,
      concurrency: 30,
      stepTimeoutMs: 3600000,
    }),
  );
} else {
  await verify();
}

async function verify() {
  const input = plan(issues, ["stable", "next"], 3);
  const references = new Map();
  const grades = new Set();
  const runner = {
    async solve(trial, key) {
      references.set(key, JSON.stringify(trial));
      return key;
    },
    async grade(trial, patch, key) {
      assert.equal(references.get(patch), JSON.stringify(trial));
      grades.add(key);
      return true;
    },
  };
  const { evaluate, swarm } = campaign(memoryStreams(), runner, {
    solvers: { calls: 60 },
    graders: { calls: 15 },
  });
  const workers = Array.from({ length: 4 }, () => swarm.work({ concurrency: 30 }));
  try {
    const run = await swarm.start(evaluate, {
      runId: "matrix",
      principalId: "ci",
      input,
      budget: 9000,
    });
    const outcome = await run.outcome({ signal: AbortSignal.timeout(60000) });
    if (outcome.status === "failed") throw outcome.error;
    assert.equal(outcome.result.length, 3000);
    assert.ok(outcome.result.every((row) => row.passed));
    assert.equal(references.size, 3000);
    assert.equal(grades.size, 3000);
    assert.equal(outcome.spent, 9000);
    console.log(
      `Trials: ${input.length} | Solves: ${references.size} | Grades: ${grades.size} | Budget: ${outcome.spent}`,
    );
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()));
  }
}
