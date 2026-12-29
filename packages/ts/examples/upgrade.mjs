import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: a library drops two functions, and four packages use the library. ----
const dropped = { parse: "fromISO", legacyNow: null }; // The replacement, if there is one.
const sources = {
  api: "dates.parse(text)",
  billing: "dates.legacyNow()", // Change legacyNow to now, and run the file again.
  docs: "dates.format(date)",
  web: "dates.parse(query)",
};

// ---- Your application: tools and decisions. Replace the decisions with calls to a model. ----
const count = { reads: 0, tests: 0, releases: 0 };
let hasCrashed = false;
const droppedIn = (code) => Object.keys(dropped).find((name) => code.includes(name));
const choosePackages = () => Object.keys(sources).filter((name) => droppedIn(sources[name]));
const read = (name) => ((count.reads += 1), sources[name]);
const proposeFix = (code, name) => dropped[name] && code.replace(name, dropped[name]);
function runTests(name, code) {
  count.tests += 1;
  if (name === "web" && !hasCrashed) {
    hasCrashed = true;
    throw new Error("The test runner crashed."); // Parade tries this step again, and only this one.
  }
  return droppedIn(code) ?? null;
}

// ---- Parade: what may happen, who does which part, and what is saved. ----
const release = capability({
  name: "releases.publish",
  input: z.object({ version: z.string(), changes: z.record(z.string(), z.string()) }),
  authorize: ({ principalId }) => principalId === "release_bot",
  execute: () => {
    count.releases += 1;
  },
});

// Checks one package. It may fix the code, or decide that a person has to.
const checker = agent({
  name: "checker",
  input: z.object({ name: z.string() }),
  run: async ({ name }, task) => {
    let code = await task.step("read", () => read(name));
    const problem = await task.step("test", () => runTests(name, code));
    if (problem === null) return { code };
    code = await task.step("fix", () => proposeFix(code, problem));
    if (code === null) return { blocked: `${problem} has no replacement` };
    const remaining = await task.step("test the fix", () => runTests(name, code));
    return remaining === null ? { code } : { blocked: `${remaining} is still used` };
  },
});

// Decides what to check, waits for every answer, and releases only if none is missing.
const lead = agent({
  name: "lead",
  input: z.object({ version: z.string() }),
  run: async ({ version }, task) => {
    const names = await task.step("choose packages", choosePackages);
    const checks = await task.delegate(
      checker,
      names.map((name) => ({ name })),
    );
    const changes = {};
    const blocked = [];
    for (const [i, check] of checks.entries()) {
      const reason = check.status === "failed" ? check.error.message : check.result.blocked;
      if (reason === undefined) changes[names[i]] = check.result.code;
      else blocked.push(`${names[i]}: ${reason}`);
    }
    if (blocked.length > 0) return { decision: "blocked", changes, blocked };
    const { status } = await task.act(release, { version, changes });
    return { decision: status === "succeeded" ? "released" : status, changes, blocked };
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, checker] });
const worker = swarm.work({ concurrency: 3 });

// CI sends the same job twice. Both calls get the outcome of the one run.
const job = {
  runId: "dates-2-0-0",
  principalId: "release_bot",
  budget: 50,
  input: { version: "2.0.0" },
};
const runs = await Promise.all([swarm.start(lead, job), swarm.start(lead, job)]);
const [outcome] = await Promise.all(runs.map((run) => run.outcome()));
await worker.stop();

console.log(outcome.status === "failed" ? outcome.error.message : outcome.result);
console.log(count, `budget used: ${outcome.spent}`);
