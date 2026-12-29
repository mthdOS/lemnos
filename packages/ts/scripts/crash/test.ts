import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs, promisify } from "node:util";
import { createSwarm, type RunOutcome } from "../../src/index.ts";
import { crashAgents, LIMITS, type SentAction } from "./agents.ts";
import { openPool, openStreams } from "./streams.ts";

/**
 * Kills worker processes, and optionally the Ursula or Postgres server, while a few runs
 * are going, then checks that no action happened twice and that every action
 * reported as done did happen. No more tasks may share a desk than its limit allows.
 *
 *   node scripts/crash/test.ts --url http://127.0.0.1:4437 [--container name] [--rust program]
 *
 * With an address such as postgres://postgres:secret@127.0.0.1:5432/postgres, the swarm runs on
 * Postgres. `--container` names the Docker container to kill and start again. `--rust` is
 * the built example `crash` of packages/rs, which then is every second worker.
 */
const { values: options } = parseArgs({
  options: {
    url: { type: "string" },
    container: { type: "string" },
    rust: { type: "string" },
    runs: { type: "string", default: "4" },
    size: { type: "string", default: "100" },
    workers: { type: "string", default: "5" },
  },
});
if (options.url === undefined)
  throw new Error("Pass --url with the address of an Ursula or Postgres server.");

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const size = Number(options.size);
const problems: string[] = [];

// Stands in for payments, mail and the like: it outlives the workers, loses
// some replies, and sometimes acts only after the caller has given up.
const acted: { key: string; text: string }[] = [];
/** The approvals that a person still has to answer, and what they answered to each action. */
const askedPerson = new Set<string>();
const approvedByKey = new Map<string, boolean>();
/** Who sits at each desk, and who has left. A worker that was frozen can come back late. */
const seated = new Map<number, Set<string>>();
const gone = new Set<string>();
const crowds: string[][] = [];
function visit(url: string, key: string, desk: number): void {
  const others = seated.get(desk) ?? new Set();
  seated.set(desk, others);
  if (url === "/leave") {
    gone.add(key);
    others.delete(key);
  } else if (!gone.has(key)) {
    others.add(key);
    if (others.size > LIMITS.desk) crowds.push([...others]);
  }
}
const service = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const { key, text, kind, desk } = JSON.parse(body) as Record<"key" | "text" | "kind", string> & {
    desk: number;
  };
  if (desk !== undefined) {
    visit(request.url!, key, desk);
    return response.end("{}");
  }
  if (request.url === "/approve") {
    askedPerson.add(key);
    return response.end("{}");
  }
  const find = () => acted.find((one) => one.key === key);
  if (request.url === "/ask") return response.end(JSON.stringify({ text: find()?.text }));
  const luck = Math.random();
  if (luck < 0.03) return request.socket.destroy();
  await pause(luck < 0.05 ? 1_800 : 5 + Math.random() * 40);
  const before = kind === "repeat" ? find() : undefined;
  if (before === undefined) acted.push({ key, text });
  if (luck > 0.96) return request.socket.destroy();
  response.end(JSON.stringify({ text: before?.text ?? text }));
});
await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
const serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;

const space = `crash_${Date.now()}`;
if (options.url.startsWith("postgres")) {
  const docs = readFileSync(new URL("../../../../docs/api.md", import.meta.url), "utf8");
  const pool = openPool(options.url, space);
  await pool.query(`create schema ${space}`);
  for (const [sql] of docs.matchAll(/create table parade_[^;]*;/g)) await pool.query(sql);
  await pool.end();
}
const { lead, writer } = crashAgents(serviceUrl);
const streams = openStreams(options.url, space);
const swarm = createSwarm({
  streams,
  limits: LIMITS,
  agents: [lead, writer],
});
const startedAt = performance.now();
const handles = await Promise.all(
  Array.from({ length: Number(options.runs) }, (_, i) =>
    swarm.start(lead, {
      runId: `run-${i}`,
      input: { size },
      principalId: "crash",
      budget: size * 50,
    }),
  ),
);

let spawned = 0;
const spawnWorker = () => {
  spawned += 1;
  const worker =
    options.rust !== undefined && spawned % 2 === 0
      ? [options.rust]
      : [process.execPath, `${import.meta.dirname}/worker.ts`];
  return spawn(worker[0]!, [...worker.slice(1), options.url!, space, serviceUrl], {
    stdio: ["ignore", "ignore", "inherit"],
  });
};
const workers: ChildProcess[] = Array.from({ length: Number(options.workers) }, spawnWorker);
const counts = {
  workersKilled: 0,
  workersFrozen: 0,
  serverKilled: 0,
  limitsChanged: 0,
  decided: 0,
};
let over = false;

async function killWorkers(): Promise<void> {
  while (!over) {
    await pause(1_300);
    const index = Math.floor(Math.random() * workers.length);
    const victim = workers[index]!;
    if (Math.random() < 0.3) {
      // Long enough for the others to take its tasks before it wakes up.
      victim.kill("SIGSTOP");
      counts.workersFrozen += 1;
      setTimeout(() => victim.kill("SIGCONT"), 4_000);
    } else {
      victim.kill("SIGKILL");
      counts.workersKilled += 1;
      workers[index] = spawnWorker();
    }
  }
}

async function killServer(container: string): Promise<void> {
  const docker = promisify(execFile).bind(undefined, "docker");
  while (!over) {
    await pause(6_000);
    if (over) return;
    await docker(["kill", container]);
    await docker(["start", container]);
    counts.serverKilled += 1;
    // An Ursula server that runs alone waits for a while before it serves again.
    await openStreams(options.url!, space).read("runs");
  }
}

/** At times the model accepts next to nothing. */
async function changeLimits(): Promise<void> {
  for (let isLow = true; !over; isLow = !isLow) {
    await pause(isLow ? 4_000 : 1_000);
    await swarm.setLimits({ model: isLow ? { calls: 2, perSecond: 1 } : LIMITS.model });
    counts.limitsChanged += 1;
  }
}

/** People take their time, answer twice, and forget some requests. */
async function answerApprovals(): Promise<void> {
  while (!over) {
    await pause(200);
    await Promise.all(
      [...askedPerson].map(async (approvalId) => {
        if (Math.random() < 0.7) return;
        askedPerson.delete(approvalId);
        if (Math.random() < 0.05) return;
        const answers = [Math.random() < 0.8, Math.random() < 0.8];
        const decisions = await Promise.all(
          answers.map((approved) => swarm.decide({ approvalId, approved }).catch(() => undefined)),
        );
        const [first, second] = decisions.map((decision) => decision?.approved);
        if (first === undefined || second === undefined) {
          // The answer may not have arrived. A person would try again.
          askedPerson.add(approvalId);
          return;
        }
        if (first !== second) problems.push(`${approvalId} was approved and rejected`);
        approvedByKey.set(approvalId.slice(0, approvalId.lastIndexOf("/")), first);
        counts.decided += 1;
      }),
    );
  }
}

const chaos = Promise.all([
  answerApprovals(),
  killWorkers(),
  changeLimits(),
  options.container === undefined ? undefined : killServer(options.container),
]);
const deadline = AbortSignal.timeout(120_000);
const outcomes = await Promise.all(
  handles.map((handle, i) =>
    handle.outcome({ signal: deadline }).catch((error: unknown) => {
      problems.push(`run-${i} did not end: ${String(error)}`);
      return undefined;
    }),
  ),
);
const seconds = (performance.now() - startedAt) / 1_000;
over = true;
await chaos;
// Whichever worker is left gives back all places, and only then ends the run for others.
for (let i = 0; i < 100; i += 1) {
  const { events } = await streams.read("runs");
  const ended = new Set((events as Listed[]).filter(({ type }) => type === "ended").map(toRun));
  if (ended.size === handles.length) break;
  if (i === 99) problems.push(`only ${ended.size} runs were announced as ended`);
  await pause(200);
}
const { events: limitLines } = await streams.read("limits");
const closed = new Set((limitLines as Listed[]).filter(({ type }) => type === "close").map(toRun));
if (closed.size !== handles.length)
  problems.push(`only ${closed.size} runs gave back their places`);
for (const worker of workers) worker.kill("SIGKILL");
// Some actions happen seconds after their caller has gone.
await pause(2_000);
service.closeAllConnections();
service.close();

const timesActed = new Map<string, number>();
for (const { key } of acted) timesActed.set(key, (timesActed.get(key) ?? 0) + 1);
for (const [key, times] of timesActed)
  if (times > 1) problems.push(`${key} happened ${times} times`);
const textByKey = new Map(acted.map(({ key, text }) => [key, text]));

const byStatus: Record<string, number> = {};
let tasksGivenUp = 0;
/** These never got up. */
const givenUp = new Set<string>();
for (const [i, outcome] of outcomes.entries()) {
  if (outcome === undefined) continue;
  if (outcome.status === "failed") {
    problems.push(`run-${i} failed: ${outcome.error.message}`);
    continue;
  }
  for (const [n, sent] of outcome.result.entries()) {
    if (typeof sent !== "string") {
      for (const action of sent) checkAction(outcome, action);
    } else if (sent.includes("workers went silent")) {
      // Asking about a lost action takes 6 s, about as long as a worker lives
      // here. Losing ten in a row at one step is rare and correctly reported.
      tasksGivenUp += 1;
      givenUp.add(`run-${i}/0.0.${n}`);
    } else {
      problems.push(`run-${i} task ${n} failed: ${sent}`);
    }
  }
}

for (const crowd of crowds) {
  const present = crowd.filter((key) => !givenUp.has(key));
  if (present.length > LIMITS.desk) problems.push(`${present.join(" and ")} shared a desk`);
}

type Listed = { type: string; run: string };
function toRun({ run }: Listed): string {
  return run;
}

function checkAction(outcome: RunOutcome<unknown>, { key, kind, status, text }: SentAction): void {
  byStatus[`${kind} ${status}`] = (byStatus[`${kind} ${status}`] ?? 0) + 1;
  const happened = textByKey.get(key);
  if (kind === "approved" && happened !== undefined && approvedByKey.get(key) !== true) {
    problems.push(`${key} happened without approval`);
  }
  if (status === "succeeded" && happened !== text) {
    problems.push(`${key} was reported as "${text}" but the service has "${happened}"`);
  }
  // A late reply can settle an action after the agent was told "unknown".
  const isRefused = status === "rejected" && kind === "approved" && happened === undefined;
  if (status !== "succeeded" && status !== "unknown" && !isRefused)
    problems.push(`${key} ended ${status}`);
  if (outcome.unknownActions.includes(key) && status === "succeeded") {
    problems.push(`${key} is listed as unknown but succeeded`);
  }
}

const spent = outcomes.reduce((sum, outcome) => sum + (outcome?.spent ?? 0), 0);
console.log(
  JSON.stringify(
    {
      space,
      seconds,
      ...counts,
      acted: acted.length,
      sat: gone.size,
      tasksGivenUp,
      spent,
      byStatus,
    },
    null,
    2,
  ),
);
if (problems.length > 0) {
  console.error(problems.slice(0, 20).join("\n"));
  console.error(`${problems.length} problems`);
}
process.exit(problems.length === 0 ? 0 : 1);
