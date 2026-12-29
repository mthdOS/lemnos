/**
 * Problem: a person has to say yes before a release goes out, and may answer on Monday. By then,
 * the server that asked is gone.
 *
 * The question is saved, and the agent waits without a server. When the answer comes, any server
 * carries on from there, and does not run the tests again.
 *
 *   node examples/approve-releases.ts
 *
 * Prints:
 *   server 1 asks: may releases.publish run with {"version":"2.0.0"}?
 *   server 1 is gone
 *   ana says yes, and the answer that counts is: yes
 *   ben says no, and the answer that counts is: yes
 *   server 2 finishes: published 2.0.0
 *   tests were run once
 */
import { z } from "zod";
import { agent, capability, createSwarm, memoryStreams } from "../src/index.ts";

let testRuns = 0;

const publish = capability({
  name: "releases.publish",
  input: z.object({ version: z.string() }),
  authorize: ({ principalId }) => principalId === "release_bot",
  approval: () => true,
  execute: ({ version }) => `published ${version}`, // Call your registry here.
});

const releaser = agent({
  name: "releaser",
  input: z.object({ version: z.string() }),
  run: async ({ version }, task) => {
    await task.step("run the tests", () => {
      testRuns += 1;
    });
    const outcome = await task.act(publish, { version });
    return outcome.status === "succeeded" ? outcome.result : `not published: ${outcome.status}`;
  },
});

const questions: string[] = [];
const streams = memoryStreams(); // postgresStreams() keeps the question when all servers restart.
const startServer = () =>
  createSwarm({
    streams,
    agents: [releaser],
    approve: ({ capability, input, approvalId }) => {
      // Post this in your chat, with buttons that send the approvalId back.
      console.log(`server 1 asks: may ${capability} run with ${JSON.stringify(input)}?`);
      questions.push(approvalId);
      return { pending: true, expiresInMs: 7 * 24 * 60 * 60 * 1000 };
    },
  });

const request = {
  runId: "release-2-0-0",
  principalId: "release_bot",
  budget: 10,
  input: { version: "2.0.0" },
};
const server1 = startServer();
const worker1 = server1.work();
await server1.start(releaser, request);
while (questions.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
await worker1.stop();
console.log("server 1 is gone");

// What your chat calls when somebody presses a button. Check who it is first.
const server2 = startServer();
const [approvalId] = questions as [string];
for (const [name, approved] of [
  ["ana", true],
  ["ben", false],
] as const) {
  const counts = await server2.decide({ approvalId, approved });
  const [said, counted] = [approved, counts.approved].map((yes) => (yes ? "yes" : "no"));
  console.log(`${name} says ${said}, and the answer that counts is: ${counted}`);
}

const worker2 = server2.work();
// The run exists, so this starts nothing and only reads how it ends.
const run = await server2.start(releaser, request);
const outcome = await run.outcome();
if (outcome.status === "failed") throw outcome.error;
console.log(`server 2 finishes: ${outcome.result}`);
console.log(`tests were run ${testRuns === 1 ? "once" : `${testRuns} times`}`);
await worker2.stop();
