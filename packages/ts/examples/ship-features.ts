/**
 * Problem: you want a software factory. A request goes in, and a tested, reviewed change comes
 * out, without anybody watching over it.
 *
 * This puts the other examples together. A planner splits the request into parts. A coder per part
 * writes code until the tests pass. A reviewer checks the result, a person approves it, and only
 * then is it merged. All of it shares one budget.
 *
 *   node examples/ship-features.ts
 *
 * Prints:
 *   a person is asked: merge add-dark-mode?
 *   api: tests passed at try 1
 *   page: tests passed at try 2
 *   docs: tests passed at try 1
 *   review: looks good
 *   merge: succeeded
 *   budget used: 15 of 60
 */
import { z } from "zod";
import { agent, capability, createSwarm, memoryStreams, tryLater } from "../src/index.ts";

// Stand in for your models, your test runner and GitHub.
let isBusy = true;
const models = {
  plan: (_request: string) => ["api", "page", "docs"],
  code: (part: string, problem: string | null) => {
    // The first call finds a busy model.
    if (isBusy) {
      isBusy = false;
      throw tryLater(new Error("Too many requests."), { afterMs: 100 });
    }
    return problem === null ? `${part} code` : `${part} code, fixed: ${problem}`;
  },
  review: (changes: string[]) => (changes.length === 3 ? "looks good" : "a part is missing"),
};
const runTests = (code: string) => (code === "page code" ? "The button has no label." : null);
const merged: string[] = [];

const merge = capability({
  name: "changes.merge",
  input: z.object({ branch: z.string(), changes: z.array(z.string()) }),
  authorize: ({ principalId }) => principalId === "factory",
  approval: () => true,
  execute: ({ branch }) => {
    merged.push(branch);
  },
  recover: ({ branch }) => (merged.includes(branch) ? { result: undefined } : undefined),
});

const coder = agent({
  name: "coder",
  input: z.object({ part: z.string() }),
  run: async ({ part }, task) => {
    let problem: string | null = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const code: string = await task.step(`write ${attempt}`, () => models.code(part, problem));
      problem = await task.step(`test ${attempt}`, () => runTests(code));
      if (problem === null) return { code, attempt };
    }
    throw new Error(`The tests still fail: ${problem}`);
  },
});

const reviewer = agent({
  name: "reviewer",
  input: z.object({ changes: z.array(z.string()) }),
  run: ({ changes }, task) => task.step("review", () => models.review(changes)),
});

const planner = agent({
  name: "planner",
  input: z.object({ request: z.string() }),
  run: async ({ request }, task) => {
    const parts = await task.step("plan", () => models.plan(request));
    const written = await task.delegate(
      coder,
      parts.map((part) => ({ part })),
    );
    const report: string[] = [];
    const changes: string[] = [];
    for (const [i, one] of written.entries()) {
      if (one.status === "failed") throw one.error;
      report.push(`${parts[i]}: tests passed at try ${one.result.attempt}`);
      changes.push(one.result.code);
    }
    const [review] = await task.delegate(reviewer, [{ changes }]);
    if (review!.status === "failed") throw review!.error;
    report.push(`review: ${review!.result}`);
    if (review!.result !== "looks good") return { report, merge: "not tried" };
    const { status } = await task.act(merge, { branch: "add-dark-mode", changes });
    return { report, merge: status };
  },
});

const questions: string[] = [];
const swarm = createSwarm({
  streams: memoryStreams(),
  agents: [planner, coder, reviewer],
  approve: ({ approvalId }) => {
    console.log("a person is asked: merge add-dark-mode?");
    questions.push(approvalId);
    return { pending: true };
  },
});
const worker = swarm.work({ silentAfterMs: 400 }); // Shorter than usual, for a quick example.
const run = await swarm.start(planner, {
  runId: "request-31",
  principalId: "factory",
  budget: 60,
  input: { request: "Add a dark mode." },
});

while (questions.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
await swarm.decide({ approvalId: questions[0]!, approved: true });

const outcome = await run.outcome();
if (outcome.status === "failed") throw outcome.error;
console.log(outcome.result.report.join("\n"));
console.log(`merge: ${outcome.result.merge}`);
console.log(`budget used: ${outcome.spent} of 60`);
await worker.stop();
