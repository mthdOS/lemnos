/**
 * Problem: a pull request changes more files than fit in one prompt.
 *
 * A lead gives each file to a reviewer of its own. The reviewers work at the same time, on as many
 * servers as you run. One that fails for good does not take the others with it.
 *
 *   node examples/review-changes.ts
 *
 * Prints:
 *   api.ts: no problems
 *   login.ts: a password is written to the log
 *   data.bin: not reviewed (This is not a text file.)
 *   cart.ts: no problems
 *   verdict: request changes
 */
import { z } from "zod";
import { agent, createSwarm, memoryStreams } from "../src/index.ts";

const files: Record<string, string> = {
  "api.ts": "return json(user)",
  "login.ts": "console.log(password)",
  "data.bin": "\0\0\0",
  "cart.ts": "total += price",
};

const reviewer = agent({
  name: "reviewer",
  input: z.object({ file: z.string() }),
  run: ({ file }, task) =>
    task.step("review", () => {
      const code = files[file]!;
      // A step that throws is tried three times before its task fails.
      if (code.includes("\0")) throw new Error("This is not a text file.");
      // Call your model here.
      return code.includes("log(password)") ? "a password is written to the log" : "no problems";
    }),
});

const lead = agent({
  name: "lead",
  input: z.object({ files: z.array(z.string()) }),
  run: async ({ files }, task) => {
    const reviews = await task.delegate(
      reviewer,
      files.map((file) => ({ file })),
    );
    // The answers have the order of the files, whichever came first.
    const lines = reviews.map((review, i) =>
      review.status === "succeeded"
        ? `${files[i]}: ${review.result}`
        : `${files[i]}: not reviewed (${review.error.message})`,
    );
    const verdict = await task.step("decide", () =>
      lines.every((line) => line.endsWith("no problems")) ? "approve" : "request changes",
    );
    return [...lines, `verdict: ${verdict}`];
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, reviewer] });
const worker = swarm.work({ concurrency: 20 }); // Up to 20 tasks at the same time.
const run = await swarm.start(lead, {
  runId: "pull-request-12",
  principalId: "review_bot",
  budget: 50,
  input: { files: Object.keys(files) },
});
const outcome = await run.outcome();
if (outcome.status === "failed") throw outcome.error;
console.log(outcome.result.join("\n"));
await worker.stop();
