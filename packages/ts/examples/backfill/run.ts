import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createSwarm } from "@mthd/parade";
import { backfillAgents, type Order } from "./agents.ts";
import { openPool, openStreams, TABLES } from "./streams.ts";

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    /** What the first worker is doing when it is killed: `convert` or `write`. */
    kill: { type: "string", default: "convert" },
    /** The built Rust example `backfill`, which then converts what is left. */
    rust: { type: "string" },
  },
});
const [url] = positionals;
if (url === undefined) throw new Error("Pass the address of a Postgres or Ursula server.");

const space = `backfill-${Date.now()}`.replace("-", url.startsWith("postgres") ? "_" : "-");
const folder = mkdtempSync(join(tmpdir(), "parade-backfill-"));
const orders = Array.from({ length: 12 }, (_, id): Order => ({ id, amount: `${id}.25` }));
writeFileSync(join(folder, "orders.json"), JSON.stringify(orders));
writeFileSync(join(folder, "log.txt"), "");

const workers: ChildProcess[] = [];
function start(program: string, args: string[]) {
  const worker = spawn(program, args, { stdio: "inherit" });
  workers.push(worker);
  return worker;
}
const startWorker = (agents: string, concurrency: number, ...killDuring: string[]) =>
  start(process.execPath, [
    fileURLToPath(new URL("worker.ts", import.meta.url)),
    url,
    space,
    folder,
    agents,
    String(concurrency),
    ...killDuring,
  ]);

const admin = url.startsWith("postgres") ? openPool(url, space) : undefined;
await admin?.query(`create schema ${space}; ${TABLES}`);
const streams = openStreams(url, space);
const { lead, converter } = backfillAgents(folder);
try {
  const swarm = createSwarm({ streams, agents: [lead, converter] });
  const run = await swarm.start(lead, {
    runId: "orders-to-cents",
    principalId: "backfill",
    budget: 100,
    input: {},
  });

  const [, signal] = await once(startWorker("lead,converter", 1, options.kill), "exit");
  console.log(`worker 1: ${signal} during ${options.kill}`);

  if (options.rust === undefined) startWorker("lead,converter", 4);
  else {
    startWorker("lead", 1);
    start(options.rust, [url, space, folder]);
  }
  const outcome = await run.outcome({ signal: AbortSignal.timeout(60_000) });
  if (outcome.status === "failed") throw outcome.error;
  console.log(`worker 2: ${options.rust === undefined ? "finished" : "finished with Rust"}`);

  const log = readFileSync(join(folder, "log.txt"), "utf8").trim().split("\n");
  for (const [work, needed] of Object.entries({ plan: 1, read: 4, convert: 4, write: 4 })) {
    console.log(`${work}: needed ${needed}, ran ${log.filter((line) => line === work).length}`);
  }
  const written = readdirSync(folder)
    .filter((name) => name.startsWith("cents-"))
    .flatMap((name) => JSON.parse(readFileSync(join(folder, name), "utf8")));
  const total = written.reduce((sum, row) => sum + row.cents, 0) / 100;
  const expected = orders.reduce((sum, order) => sum + Number(order.amount), 0);
  console.log(`orders: ${orders.length} in, ${written.length} out`);
  console.log(`total: ${expected} in, ${total} out`);
} finally {
  for (const worker of workers) {
    if (worker.exitCode !== null || worker.signalCode !== null) continue;
    worker.kill();
    await once(worker, "exit");
  }
  if (existsSync(folder)) rmSync(folder, { recursive: true });
  await admin?.query(`drop schema ${space} cascade`);
}
process.exit(); // The streams keep a connection open.
