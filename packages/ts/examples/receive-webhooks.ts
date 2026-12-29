/**
 * Problem: GitHub sends the same webhook more than once, and to any of your servers. Each issue
 * should still be triaged once.
 *
 * The ID of the issue is the ID of the run. Starting a run that exists starts nothing, and gives
 * the server the answer of the first one.
 *
 *   node examples/receive-webhooks.ts
 *
 * Prints:
 *   server 1, issue 7: bug
 *   server 2, issue 7: bug
 *   server 1, issue 7: bug
 *   server 2, issue 8: question
 *   model calls: 2
 */
import { z } from "zod";
import { agent, createSwarm, memoryStreams } from "../src/index.ts";

let modelCalls = 0;

const triage = agent({
  name: "triage",
  input: z.object({ title: z.string() }),
  run: ({ title }, task) =>
    task.step("choose a label", () => {
      modelCalls += 1; // Call your model here.
      return title.includes("crash") ? "bug" : "question";
    }),
});

// Two servers that share one place to save their work. Use postgresStreams() for real servers.
const streams = memoryStreams();
const servers = [1, 2].map(() => createSwarm({ streams, agents: [triage] }));
const workers = servers.map((server) => server.work());

async function onIssueOpened(server: number, issue: { id: number; title: string }) {
  const run = await servers[server - 1]!.start(triage, {
    runId: `issue-${issue.id}`,
    principalId: "github",
    budget: 10,
    input: { title: issue.title },
  });
  const outcome = await run.outcome();
  if (outcome.status === "failed") throw outcome.error;
  return `server ${server}, issue ${issue.id}: ${outcome.result}`;
}

const crash = { id: 7, title: "The app crashes on start" };
const question = { id: 8, title: "How do I change the colour?" };
const answers = await Promise.all([
  onIssueOpened(1, crash),
  onIssueOpened(2, crash),
  onIssueOpened(1, crash),
  onIssueOpened(2, question),
]);
console.log(answers.join("\n"));
console.log(`model calls: ${modelCalls}`);
await Promise.all(workers.map((worker) => worker.stop()));
