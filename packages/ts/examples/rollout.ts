import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: a load balancer, and how many requests fail in each version. ----
const errorRate: Record<string, number> = { "2.1.0": 0.001, "2.2.0": 0.08, "2.3.0": 0.001 };
const traffic: Record<string, number[]> = {}; // Every share that a version was given, in order.
let probes = 0;
async function measureErrors(version: string, signal: AbortSignal): Promise<number> {
  probes += 1;
  // The first probe hangs. It ends when the worker's time limit aborts the signal.
  if (probes === 1) await new Promise((_, reject) => signal.addEventListener("abort", reject));
  return errorRate[version]!;
}

// ---- Your application's decision. A model could read the logs and make it. ----
const isHealthy = (errors: number) => errors < 0.01;

// ---- Parade ----
const shiftTraffic = capability({
  name: "traffic.shift",
  input: z.object({ version: z.string(), percent: z.number().min(0).max(100) }),
  authorize: ({ principalId }) => principalId === "deployer",
  approval: ({ input }) => input.percent === 100, // The last stage needs a person.
  execute: ({ version, percent }) => {
    (traffic[version] ??= []).push(percent);
  },
  recover: "repeat", // Setting the same share twice is the same as setting it once.
});

const deployer = agent({
  name: "deployer",
  input: z.object({ version: z.string() }),
  run: async ({ version }, task) => {
    // Each stage depends on the one before it, so there is nothing to delegate.
    for (const percent of [1, 10, 100]) {
      const shift = await task.act(shiftTraffic, { version, percent });
      const errors =
        shift.status === "succeeded"
          ? await task.step(`measure at ${percent}%`, () => measureErrors(version, task.signal))
          : undefined;
      if (errors !== undefined && isHealthy(errors)) continue;
      await task.act(shiftTraffic, { version, percent: 0 });
      const reason = errors === undefined ? shift.status : `${errors * 100}% errors`;
      return `back to 0% (${reason} at ${percent}%)`;
    }
    return "live at 100%";
  },
});

// Where approve() leaves its questions. Yours could be a chat channel with two buttons.
const questions = new Map<string, string>();
const streams = memoryStreams();
const startServer = () => {
  const swarm = createSwarm({
    streams,
    agents: [deployer],
    approve: ({ input, approvalId }) => {
      questions.set((input as { version: string }).version, approvalId);
      return { pending: true, expiresInMs: 24 * 60 * 60 * 1000 };
    },
  });
  return { swarm, worker: swarm.work({ stepTimeoutMs: 300 }) };
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const server1 = startServer();
const versions = Object.keys(errorRate);
const runs = await Promise.all(
  versions.map((version) =>
    server1.swarm.start(deployer, {
      runId: `rollout-${version.replaceAll(".", "-")}`,
      principalId: "deployer",
      budget: 30,
      input: { version },
    }),
  ),
);
while (questions.size < 2) await pause(10);
await runs[1]!.outcome(); // The unhealthy version ends without a person.
await server1.worker.stop();
console.log(`server 1 stopped, waiting for a person: ${[...questions.keys()].sort().join(", ")}`);

// The answers arrive at another server, which carries on.
const server2 = startServer();
const answer = async (person: string, version: string, approved: boolean) => {
  const counted = await server2.swarm.decide({ approvalId: questions.get(version)!, approved });
  const word = (yes: boolean) => (yes ? "yes" : "no");
  console.log(`${person} on ${version}: ${word(approved)} (counts: ${word(counted.approved)})`);
};
await answer("ana", "2.1.0", true);
await answer("ben", "2.1.0", false);
await answer("ben", "2.3.0", false);

for (const [i, run] of runs.entries()) {
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  const version = versions[i]!;
  console.log(`${version}: ${outcome.result}, shares: ${traffic[version]!.join(", ")}`);
}
console.log(`probes: ${probes}`);
await server2.worker.stop();
