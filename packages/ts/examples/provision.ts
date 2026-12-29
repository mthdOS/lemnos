import {
  agent,
  capability,
  createParade,
  createSwarm,
  knownFailure,
  memoryStore,
  memoryStreams,
} from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: a cloud that starts a new cluster for every request it accepts. ----
type Cluster = { id: string; name: string; region: string; tag: string };
class NoCapacity extends Error {}
const clusters: Cluster[] = [];
let isListUpToDate = false;
const cloud = {
  async create(name: string, region: string, tag: string): Promise<Cluster> {
    if (name === "search" && region === "paris") throw new NoCapacity("Paris is full.");
    const cluster = { id: `db-${clusters.length + 1}`, name, region, tag };
    clusters.push(cluster);
    // These two clusters exist now, but the caller never hears about them.
    if (name === "billing" || name === "ledger") throw new Error("The connection closed.");
    return cluster;
  },
  /** Finds a cluster by the tag it was created with. "ledger" is missing from it for a while. */
  async find(tag: string): Promise<Cluster | undefined> {
    const cluster = clusters.find((one) => one.tag === tag);
    return cluster?.name === "ledger" && !isListUpToDate ? undefined : cluster;
  },
};

// ---- Parade ----
const createCluster = capability({
  name: "clusters.create",
  input: z.object({ name: z.string(), region: z.enum(["paris", "oslo"]) }),
  authorize: ({ principalId }) => principalId === "platform",
  approval: ({ input }) => input.name === "payroll", // Personal data needs a person's yes.
  execute: async ({ name, region }, { idempotencyKey }) => {
    try {
      return await cloud.create(name, region, idempotencyKey);
    } catch (error) {
      // A refusal proves that there is no cluster. A closed connection proves nothing.
      if (error instanceof NoCapacity) throw knownFailure(error);
      throw error;
    }
  },
  // It looks, and never creates. Finding nothing is no proof either, so that stays unknown.
  recover: async (_input, { idempotencyKey }) => {
    const cluster = await cloud.find(idempotencyKey);
    return cluster && { result: cluster };
  },
});

const provisioner = agent({
  name: "provisioner",
  input: z.object({ name: z.string() }),
  run: async ({ name }, task) => {
    for (const region of ["paris", "oslo"] as const) {
      const created = await task.act(createCluster, { name, region });
      if (created.status === "succeeded") return `created in ${region}`;
      // Another region is safe only if this one certainly has no cluster.
      if (created.status !== "failed") return `${created.status} in ${region}, so it stops`;
    }
    return "no region has room";
  },
});

const lead = agent({
  name: "lead",
  input: z.object({ names: z.array(z.string()) }),
  run: async ({ names }, task) => {
    const inputs = names.map((name) => ({ name }));
    const done = await task.delegate(provisioner, inputs);
    return done.map((one) => (one.status === "succeeded" ? one.result : one.error.message));
  },
});

// Where approve() leaves its questions. Yours could be a chat channel with two buttons.
const questions: string[] = [];
const streams = memoryStreams();
const startServer = () => {
  const swarm = createSwarm({
    streams,
    agents: [lead, provisioner],
    approve: ({ approvalId }) => {
      questions.push(approvalId);
      return { pending: true, expiresInMs: 24 * 60 * 60 * 1000 };
    },
  });
  return { swarm, worker: swarm.work() };
};

const names = ["orders", "search", "billing", "ledger", "payroll"];
const server1 = startServer();
const run = await server1.swarm.start(lead, {
  runId: "new-clusters",
  principalId: "platform",
  budget: 40,
  input: { names },
});
while (questions.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
await server1.worker.stop();
console.log("server 1 stopped, payroll waits for a person");

// The answer arrives at another server, which carries on.
const server2 = startServer();
await server2.swarm.decide({ approvalId: questions[0]!, approved: true });
const outcome = await run.outcome();
await server2.worker.stop();
if (outcome.status === "failed") throw outcome.error;
for (const [i, line] of outcome.result.entries()) console.log(`${names[i]}: ${line}`);

// This check does not rely on Parade. It counts the clusters in the cloud.
const countOf = (name: string) => clusters.filter((one) => one.name === name).length;
console.log(`clusters: ${names.map((name) => `${name} ${countOf(name)}`).join(", ")}`);

// The operator looks up what is unknown by its tag, once the cloud's list is up to date.
isListUpToDate = true;
for (const tag of outcome.unknownActions) {
  console.log(
    `operator finds: ${(await cloud.find(tag))?.name ?? "nothing, and looks again later"}`,
  );
}

// ---- The same action behind a button, without a swarm. The form chose the key. ----
const parade = createParade({ store: memoryStore() });
async function click(label: string, region: string) {
  const { status } = await parade.execute(createCluster, {
    input: { name: "reports", region },
    principalId: "platform",
    idempotencyKey: "form-7",
  });
  console.log(`${label}: ${status}, clusters: ${countOf("reports")}`);
}
await click("click", "paris");
await click("second click", "paris");
await click("same form, other region", "oslo");
