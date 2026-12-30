import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

const migrate = agent({
  name: "migrate",
  input: z.string(),
  run: async (repo, task) => {
    let failure = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const patch = await task.step("edit", () => propose(repo, failure), {
        needs: ["model"],
      });
      failure = await task.step("test", () => test(repo, patch));
      if (failure === null) return "passed";
    }
    return "review";
  },
});

const lead = agent({
  name: "lead",
  input: z.array(z.string()),
  run: async (repos, task) => {
    const results = await task.delegate(migrate, repos);
    return repos.filter((_, i) => {
      const result = results[i];
      return result.status === "failed" || result.result !== "passed";
    });
  },
});

let edits = 0;
let tests = 0;
let interrupt = true;
let active = 0;
let peak = 0;

async function propose(repo, failure) {
  edits++;
  active++;
  peak = Math.max(peak, active);
  await new Promise((resolve) => setImmediate(resolve));
  active--;
  if (repo === "billing" && !failure) return { timeoutMs: 5 };
  return { timeoutMs: 5000 };
}

function test(repo, patch) {
  tests++;
  if (repo === "search" && interrupt) {
    interrupt = false;
    throw new Error("Lost connection to CI");
  }
  if (patch.timeoutMs !== 5000) return "Expected a five-second timeout";
  if (repo === "mobile") return "Client version does not support timeoutMs";
  return null;
}

const swarm = createSwarm({
  agents: [lead, migrate],
  streams: memoryStreams(),
  limits: { model: { calls: 5 } },
});
const workers = Array.from({ length: 4 }, () => swarm.work({ concurrency: 10 }));

try {
  const services = Array.from({ length: 997 }, (_, i) => `service-${i}`);
  const run = await swarm.start(lead, {
    runId: "timeouts-v2",
    principalId: "platform-team",
    budget: 4000,
    input: ["billing", "search", "mobile", ...services],
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  console.log("Needs review:", outcome.result);
  console.log({ edits, tests, peak, spent: outcome.spent });
} finally {
  await Promise.all(workers.map((worker) => worker.stop()));
}
