/**
 * Problem: an agent goes around in circles, and you find out from the bill.
 *
 * Every run has a budget that all of its agents share. Parade takes the cost of a step before the
 * step starts, so a run cannot spend more than you gave it.
 *
 *   node examples/cap-spending.ts
 *
 * Prints:
 *   careful: succeeded, spent 7 of 20
 *   endless: failed, spent 20 of 20
 *   searches paid for: 22
 */
import { z } from "zod";
import { agent, createSwarm, memoryStreams } from "../src/index.ts";

let searches = 0;

const researcher = agent({
  name: "researcher",
  input: z.object({ question: z.string(), enough: z.number().nullable() }),
  run: async ({ question, enough }, task) => {
    const notes: string[] = [];
    // The model decides when it knows enough. If it never does, the budget ends the loop.
    while (enough === null || notes.length < enough) {
      const note = await task.step("search", () => {
        searches += 1;
        return `note ${notes.length + 1} on ${question}`;
      });
      notes.push(note);
    }
    // One unit can be a cent, or a thousand tokens. A large model costs more of them.
    return await task.step("write", () => `A report from ${notes.length} notes.`, { cost: 5 });
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [researcher] });
const worker = swarm.work();

async function research(runId: string, budget: number, enough: number | null) {
  const run = await swarm.start(researcher, {
    runId,
    principalId: "research_bot",
    budget,
    input: { question: "durable agents", enough },
  });
  const outcome = await run.outcome();
  console.log(`${runId}: ${outcome.status}, spent ${outcome.spent} of ${budget}`);
}

await research("careful", 20, 2);
await research("endless", 20, null);
console.log(`searches paid for: ${searches}`);
await worker.stop();
