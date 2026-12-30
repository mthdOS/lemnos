import { runInNewContext } from "node:vm";
import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: send(to, text) becomes send({ to, text }), and three packages call it. ----
const newClient = {
  send(message) {
    if (typeof message?.to !== "string") throw new Error("send() needs { to, text }");
    return `${message.to}: ${message.text}`;
  },
};
const packages = {
  api: { code: `(client) => client.send("ana", "hi")`, expected: "ana: hi" },
  docs: { code: `() => "How to use it"`, expected: "How to use it" },
  sdk: { code: `(client, ...message) => client.send(...message)`, expected: "ana: hi" },
  worker: {
    code: `(client) => ["ana", "ben"].map((to) => client.send(to, "hi"))`,
    expected: "ana: hi,ben: hi",
  },
};

// ---- Your application: a stand-in for the model, a sandbox and a Git host. ----
// The model's first and second try for each package. Nothing below knows which ones are right.
const replies = {
  api: [`(client) => client.send({ to: "ana", text: "hi" })`],
  sdk: [`(client, message) => client.send(message)`, `(client, to) => client.send({ to })`],
  worker: [
    `(client) => ["ana", "ben"].map((to) => client.send({ text: "hi" }))`,
    `(client) => ["ana", "ben"].map((to) => client.send({ to, text: "hi" }))`,
  ],
};
const count = { edits: 0, tests: 0, pulls: 0, releases: 0 };
const findCallers = () =>
  Object.keys(packages).filter((name) => packages[name].code.includes("send("));
const askModel = (name, attempt) => ((count.edits += 1), replies[name][attempt - 1]);
let hasCrashed = false;
function runTests(name, code) {
  count.tests += 1;
  if (name === "api" && !hasCrashed) {
    hasCrashed = true;
    throw new Error("The sandbox crashed."); // Parade runs this step again, and only this one.
  }
  try {
    const printed = String(runInNewContext(code)(newClient, "ana", "hi"));
    return printed === packages[name].expected ? null : `got "${printed}"`;
  } catch (error) {
    return error.message;
  }
}

// ---- Parade: what may happen, who does which part, and what is saved. ----
const openPull = capability({
  name: "pulls.open",
  input: z.object({ name: z.string(), code: z.string() }),
  authorize: ({ principalId }) => principalId === "migration_bot",
  execute: () => void (count.pulls += 1),
});
const release = capability({
  name: "client.release",
  input: z.object({ version: z.string() }),
  authorize: ({ principalId }) => principalId === "migration_bot",
  approval: () => true, // A person reviews the pull requests first.
  execute: () => void (count.releases += 1),
});

// Changes one package. It gets one chance to repair its work, and then a person takes over.
const migrator = agent({
  name: "migrator",
  input: z.object({ name: z.string() }),
  run: async ({ name }, task) => {
    let problem;
    for (const attempt of [1, 2]) {
      const code = await task.step("edit", () => askModel(name, attempt, problem));
      problem = await task.step("test", () => runTests(name, code));
      if (problem !== null) continue;
      const pull = await task.act(openPull, { name, code });
      return { passed: pull.status === "succeeded", attempt, note: `pull request: ${pull.status}` };
    }
    return { passed: false, attempt: 2, note: problem };
  },
});

// Decides what to change, waits for every package, and releases only if all of them passed.
const lead = agent({
  name: "lead",
  input: z.object({ version: z.string() }),
  run: async ({ version }, task) => {
    const names = await task.step("find callers", findCallers);
    const outcomes = await task.delegate(
      migrator,
      names.map((name) => ({ name })),
    );
    const report = outcomes.map((outcome, i) =>
      outcome.status === "succeeded"
        ? { name: names[i], ...outcome.result }
        : { name: names[i], passed: false, note: outcome.error.message },
    );
    if (!report.every(({ passed }) => passed)) return { report, release: "blocked" };
    return { report, release: (await task.act(release, { version })).status };
  },
});

const swarm = createSwarm({
  streams: memoryStreams(),
  agents: [lead, migrator],
  approve: () => ({ approved: true }), // Ask a person here. This one says yes.
});
const worker = swarm.work();

// CI sends the same job twice. Both calls get the outcome of the one run.
const job = {
  runId: "client-2-0-0",
  principalId: "migration_bot",
  budget: 50,
  input: { version: "2.0.0" },
};
try {
  const runs = await Promise.all([swarm.start(lead, job), swarm.start(lead, job)]);
  const [outcome] = await Promise.all(runs.map((run) => run.outcome()));

  if (outcome.status === "failed") console.log(outcome.error.message);
  else {
    console.table(outcome.result.report);
    console.log(`release: ${outcome.result.release}`);
  }
  console.log(count, `budget used: ${outcome.spent}`);
} finally {
  await worker.stop();
}
