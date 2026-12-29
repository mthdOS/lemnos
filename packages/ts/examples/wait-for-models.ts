/**
 * Problem: your model provider answers "too many requests" when many agents call it at once, and
 * is sometimes down altogether.
 *
 * An agent that is told to come back later waits without a worker, and that is not a failure. Once
 * it has waited for long enough, it goes on with another model.
 *
 *   node examples/wait-for-models.ts
 *
 * Prints:
 *   8 emails sorted by the large model
 *   the large model said "too busy" at least 6 times
 *   budget used: 16
 *   while the large model is down: sorted by the small model
 */
import { z } from "zod";
import { agent, createSwarm, memoryStreams, tryLater } from "../src/index.ts";

class TooBusy extends Error {}

// Stands in for a provider that allows two calls at once.
let isDown = false;
let calls = 0;
let refused = 0;
async function askLargeModel(_prompt: string): Promise<string> {
  if (isDown || calls === 2) {
    refused += 1;
    throw new TooBusy("Too many requests.");
  }
  calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 50));
  calls -= 1;
  return "large";
}
const askSmallModel = async (_prompt: string) => "small";

const sorter = agent({
  name: "sorter",
  input: z.object({ email: z.string() }),
  run: async ({ email }, task) => {
    try {
      return await task.step("sort", async () => {
        try {
          return await askLargeModel(email);
        } catch (error) {
          // Use the pause that your provider asks for, often in the header "retry-after".
          if (error instanceof TooBusy) throw tryLater(error, { afterMs: 100, forAtMostMs: 5_000 });
          throw error;
        }
      });
    } catch {
      return await task.step("sort with the small model", () => askSmallModel(email));
    }
  },
});

const lead = agent({
  name: "lead",
  input: z.object({ emails: z.array(z.string()) }),
  run: async ({ emails }, task) => {
    const sorted = await task.delegate(
      sorter,
      emails.map((email) => ({ email })),
    );
    return sorted.map((one) => (one.status === "succeeded" ? one.result : "failed"));
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, sorter] });
// Workers look for waiting tasks four times in this period. The default is 10 seconds.
const worker = swarm.work({ silentAfterMs: 400 });

async function sort(runId: string, count: number) {
  const emails = Array.from({ length: count }, (_, i) => `email ${i}`);
  const request = { runId, principalId: "inbox_bot", budget: 100, input: { emails } };
  const outcome = await (await swarm.start(lead, request)).outcome();
  if (outcome.status === "failed") throw outcome.error;
  return outcome;
}

const busy = await sort("monday", 8);
console.log(
  `${busy.result.filter((by) => by === "large").length} emails sorted by the large model`,
);
console.log(`the large model said "too busy" ${refused >= 6 ? "at least 6 times" : refused}`);
console.log(`budget used: ${busy.spent}`); // 1 to give out each email, and 1 to sort it.

isDown = true;
const down = await sort("tuesday", 1);
console.log(`while the large model is down: sorted by the ${down.result[0]} model`);
await worker.stop();
