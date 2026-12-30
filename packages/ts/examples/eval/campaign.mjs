import { agent, createSwarm } from "@mthd/parade";
import { z } from "zod";

const patchRef = z.string().min(1);
const verdict = z.boolean();
const trialInput = z.object({
  issue: z.string().min(1),
  build: z.string().min(1),
  repeat: z.number().int().positive(),
});

// Both callbacks receive a stable job key. A lost reply must reconnect to the same job.
export function campaign(streams, runner, limits) {
  const trial = agent({
    name: "trial",
    input: trialInput,
    run: async (input, task) => {
      const key = `${task.runId}/${task.id}`;
      const solve = async () => patchRef.parse(await runner.solve(input, key, task.signal));
      const grade = async (patch) =>
        verdict.parse(await runner.grade(input, patch, key, task.signal));

      const patch = await task.step("solve", solve, { needs: ["solvers"] });
      return task.step("grade", () => grade(patch), { needs: ["graders"] });
    },
  });

  const evaluate = agent({
    name: "evaluate",
    input: z.array(trialInput).min(1),
    run: async (trials, task) => {
      const outcomes = await task.delegate(trial, trials);
      return outcomes.map((outcome, i) => ({
        ...trials[i],
        passed: outcome.status === "succeeded" ? outcome.result : null,
      }));
    },
  });

  const swarm = createSwarm({ streams, agents: [evaluate, trial], limits });
  return { evaluate, swarm };
}

export function plan(issues, builds, repeats) {
  if (builds.length !== 2 || builds[0] === builds[1])
    throw new Error("Supply two distinct builds.");
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("Invalid repeat count.");
  if (!issues.length || new Set(issues).size !== issues.length)
    throw new Error("Expected unique issues.");
  return issues.flatMap((issue) =>
    builds.flatMap((build) =>
      Array.from({ length: repeats }, (_, i) => ({ issue, build, repeat: i + 1 })),
    ),
  );
}

export function report(rows, [baseline, candidate]) {
  const missing = rows.filter((row) => row.passed === null);
  if (missing.length) return { incomplete: missing };
  const scores = new Map();
  for (const { issue, build, passed } of rows) {
    if (!scores.has(issue)) scores.set(issue, { before: 0, after: 0 });
    const score = scores.get(issue);
    if (passed && build === baseline) score.before++;
    if (passed && build === candidate) score.after++;
  }
  const regressions = [];
  let before = 0;
  let after = 0;
  for (const [issue, score] of scores) {
    before += score.before;
    after += score.after;
    if (score.after < score.before) regressions.push({ issue, ...score });
  }
  return { before, after, perBuild: rows.length / 2, regressions };
}
