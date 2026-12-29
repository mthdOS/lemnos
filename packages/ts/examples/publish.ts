import { Pool } from "pg";
import {
  agent,
  capability,
  createParade,
  createSwarm,
  knownFailure,
  memoryStore,
  memoryStreams,
  postgresStore,
} from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: a package registry that never replaces a version, and may not answer. ----
class VersionExists extends Error {}
const versions = new Map<string, { checksum: string; key: string }>();
let uploads = 0;
const registry = {
  async upload(id: string, checksum: string, key: string, signal: AbortSignal) {
    uploads += 1;
    if (versions.has(id)) throw new VersionExists(`${id} was already published.`);
    // The registry never gets "lost". For "cut" and "slow", only its reply is missing.
    if (!id.startsWith("lost")) versions.set(id, { checksum, key });
    if (id.startsWith("lost") || id.startsWith("cut")) throw new Error("The connection closed.");
    if (id.startsWith("slow")) {
      await new Promise((_, reject) => signal.addEventListener("abort", reject));
    }
    return { url: `https://registry.example.com/${id}` };
  },
  /** The registry's own record. This is what an operator looks at. */
  find: (key: string) => [...versions].find(([, version]) => version.key === key)?.[0],
};

// ---- Parade ----
const publish = capability({
  name: "packages.publish",
  input: z.object({ id: z.string().includes("@"), checksum: z.string() }),
  authorize: ({ principalId }) => principalId.startsWith("ci_"),
  approval: ({ input }) => input.id.endsWith(".0.0"), // A major version needs a person.
  execute: async ({ id, checksum }, { idempotencyKey, signal }) => {
    try {
      return await registry.upload(id, checksum, idempotencyKey, signal);
    } catch (error) {
      // A refusal proves that this upload changed nothing. Silence proves nothing.
      if (error instanceof VersionExists) throw knownFailure(error);
      throw error;
    }
  },
  // Only a swarm uses this. It looks, and never uploads again.
  recover: (_input, { idempotencyKey }) => {
    const id = registry.find(idempotencyKey);
    return id === undefined ? undefined : { result: { url: `https://registry.example.com/${id}` } };
  },
});

// ---- 1. From a CI job, without a swarm. The key stays the same when the job runs again. ----
const [url] = process.argv.slice(2); // A Postgres server, or nothing to remember in memory.
const schema = `publish_${Date.now()}`;
const pool =
  url === undefined
    ? undefined
    : new Pool({ connectionString: url, options: `-c search_path=${schema}` });
await pool?.query(`
  create schema ${schema};
  create table parade_executions (
    execution_id uuid primary key,
    capability text not null,
    principal_id text not null,
    idempotency_key text not null,
    input_hash text not null,
    status text,
    value text,
    created_at timestamptz not null default now(),
    alive_until timestamptz not null,
    unique (capability, principal_id, idempotency_key)
  );`);
const parade = createParade({
  store: pool === undefined ? memoryStore() : postgresStore({ pool }),
  approve: () => ({ approved: false }), // Ask a person here. This one says no.
  timeoutMs: 300,
});

type Job = { id: string; checksum?: string; by?: string; signal?: AbortSignal };
async function job(label: string, { id, checksum = "aaa", by = "ci_main", signal }: Job) {
  const before = uploads;
  const { status } = await parade.execute(publish, {
    input: { id, checksum },
    principalId: by,
    idempotencyKey: `publish-${id}`,
    ...(signal === undefined ? {} : { signal }),
  });
  console.log(`${label}: ${status}, uploads: ${uploads - before}`);
}

await job("first try", { id: "dates@1.0.1" });
await job("the job runs again", { id: "dates@1.0.1" });
await job("same key, other contents", { id: "dates@1.0.1", checksum: "bbb" });
await job("same key, other user", { id: "dates@1.0.1", by: "ci_mirror" });
await job("a fork", { id: "dates@1.0.2", by: "fork" });
await job("a major version", { id: "dates@2.0.0" });
await job("cancelled before", { id: "dates@1.0.3", signal: AbortSignal.abort() });
await job("cancelled during", { id: "slow@0.9.0", signal: AbortSignal.timeout(100) });
await job("no reply", { id: "slow@1.0.0-rc.1" });
await job("no reply, runs again", { id: "slow@1.0.0-rc.1" });
await parade
  .execute(publish, { input: { id: "dates" }, principalId: "ci_main", idempotencyKey: "x" })
  .catch((error: Error) => console.log(`no version: ${error.name}`));

// The operator looks at the registry before anything else, and finds the version.
console.log(`operator finds: ${registry.find("publish-slow@1.0.0-rc.1")}`);
if (pool !== undefined) {
  await pool.query(
    `update parade_executions set status = 'succeeded', value = '{"url": "checked by hand"}'
     where idempotency_key = 'publish-slow@1.0.0-rc.1' and status = 'unknown'`,
  );
  await job("no reply, after the operator", { id: "slow@1.0.0-rc.1" });
}

// ---- 2. From a swarm, which looks by itself. ----
const publisher = agent({
  name: "publisher",
  input: z.object({ id: z.string() }),
  run: async ({ id }, task) =>
    `${id}: ${(await task.act(publish, { id, checksum: "aaa" })).status}`,
});
const lead = agent({
  name: "lead",
  input: z.object({ ids: z.array(z.string()) }),
  run: async ({ ids }, task) => {
    const published = await task.delegate(
      publisher,
      ids.map((id) => ({ id })),
    );
    return published.map((one) => (one.status === "succeeded" ? one.result : one.error.message));
  },
});
const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, publisher] });
const worker = swarm.work();
uploads = 0;
const run = await swarm.start(lead, {
  runId: "release-7",
  principalId: "ci_main",
  budget: 30,
  input: { ids: ["money@3.1.0", "cut@3.1.0", "lost@3.1.0", "dates@1.0.1"] },
});
const outcome = await run.outcome();
await worker.stop();
if (outcome.status === "failed") throw outcome.error;
console.log(`${outcome.result.join("\n")}\nuploads: ${uploads}`);
for (const key of outcome.unknownActions) {
  // Not found is not proof either: a slow upload can still arrive. Wait, look again, then decide.
  console.log(`operator checks ${key}: ${registry.find(key) ?? "not in the registry"}`);
}
await pool?.query(`drop schema ${schema} cascade`);
await pool?.end();
