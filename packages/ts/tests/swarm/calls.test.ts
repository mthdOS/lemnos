import { describe, expect, it } from "vitest";
import { agent, createSwarm, memoryStreams, type SwarmOptions } from "../../src/index.ts";
import { anyObject, machineOn, pause } from "./fixtures.ts";

const FAST = { silentAfterMs: 40, onError: () => {} };
const REQUEST = { principalId: "u", budget: 1_000 };

/** A swarm that labels documents with one model call each. */
function labelers(options: Omit<SwarmOptions, "agents">, call: (n: number) => Promise<string>) {
  const label = agent({
    name: "label",
    input: anyObject<{ n: number }>(),
    run: ({ n }, task) => task.step("label", () => call(n), { needs: ["model"] }),
  });
  const lead = agent({
    name: "lead",
    input: anyObject<{ count: number }>(),
    run: async ({ count }, task) => {
      const documents = Array.from({ length: count }, (_, n) => ({ n }));
      const labels = await task.delegate(label, documents);
      return labels.filter(({ status }) => status === "succeeded").length;
    },
  });
  /** Says why it could not make the call. */
  const complain = agent({
    name: "complain",
    input: anyObject(),
    run: (_, task) =>
      task
        .step("label", () => call(0), { needs: ["model"] })
        .catch((error: Error) => error.message),
  });
  return {
    label,
    lead,
    complain,
    swarm: createSwarm({ ...options, agents: [lead, label, complain] }),
  };
}

describe("a limit for calls", () => {
  it("keeps a whole dataset within what a provider accepts, over all workers", async () => {
    const started: number[] = [];
    let [now, most, refused] = [0, 0, 0];
    // Accepts 100 calls in any second.
    const provider = async () => {
      const at = performance.now();
      if (started.filter((before) => before > at - 1_000).length >= 100) refused += 1;
      started.push(at);
      most = Math.max(most, ++now);
      await pause(20);
      now -= 1;
      return "label";
    };
    const limits = { model: { calls: 4, perSecond: 90 } };
    const { lead, swarm } = labelers({ streams: memoryStreams(), limits }, provider);
    const workers = [1, 2, 3].map(() => swarm.work({ silentAfterMs: 1_000 }));
    const run = await swarm.start(lead, { ...REQUEST, runId: "r", input: { count: 150 } });
    expect(await run.outcome()).toMatchObject({ status: "succeeded", result: 150, spent: 300 });
    expect({ refused, calls: started.length }).toEqual({ refused: 0, calls: 150 });
    expect(most).toBeLessThanOrEqual(4);
    // No faster than the limit, and not much slower.
    const seconds = (started.at(-1)! - started[0]!) / 1_000;
    expect(seconds).toBeGreaterThan(1.5);
    expect(seconds).toBeLessThan(4);
    await Promise.all(workers.map((worker) => worker.stop()));
  });

  it("lets others go on when a worker dies during a call, even if all of them wait", async () => {
    const streams = memoryStreams();
    const machine = machineOn(streams);
    const limits = { model: { calls: 1 } };
    let isCalling = false;
    const doomed = labelers({ streams: machine.streams, limits }, async () => {
      isCalling = true;
      machine.kill();
      return new Promise(() => {});
    });
    const { label, swarm } = labelers({ streams, limits }, async () => "label");
    doomed.swarm.work(FAST);
    const first = await swarm.start(label, { ...REQUEST, runId: "first", input: { n: 1 } });
    while (!isCalling) await pause(1);
    const second = await swarm.start(label, { ...REQUEST, runId: "second", input: { n: 2 } });
    // It has room for one task, and takes the second run's before the first worker looks dead.
    const worker = swarm.work({ ...FAST, concurrency: 1 });
    for (const run of [first, second]) {
      expect(await run.outcome()).toMatchObject({ status: "succeeded" });
    }
    await worker.stop();
  });

  it("can be changed for all workers while calls wait", async () => {
    let [now, most] = [0, 0];
    const streams = memoryStreams();
    const options = { streams, limits: { model: { calls: 1, perSecond: 0.1 } } };
    const { lead, swarm } = labelers(options, async () => {
      most = Math.max(most, ++now);
      await pause(10);
      now -= 1;
      return "label";
    });
    const errors: unknown[] = [];
    const work = () => swarm.work({ onError: (error) => errors.push(error) });
    const workers = [work(), work()];
    const run = await swarm.start(lead, { ...REQUEST, runId: "r", input: { count: 40 } });
    // The second call would start ten seconds after the first.
    while (most === 0) await pause(1);
    await pause(50);
    // Another process changes the limit, and must know the swarm's limits for that.
    await labelers(options, async () => "").swarm.setLimits({ model: { calls: 5 } });
    expect(await run.outcome()).toMatchObject({ status: "succeeded", result: 40 });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(5);
    expect(errors).toEqual([]);
    await Promise.all(workers.map((worker) => worker.stop()));
  });

  it("does not hold up a worker that stops", async () => {
    const { lead, swarm } = labelers(
      { streams: memoryStreams(), limits: { model: { perSecond: 0.01 } } },
      async () => "label",
    );
    const worker = swarm.work(FAST);
    await swarm.start(lead, { ...REQUEST, runId: "r", input: { count: 3 } });
    await pause(50);
    await worker.stop();
  });

  it("is refused where it could not work", async () => {
    const create = (limits: SwarmOptions["limits"]) => () =>
      labelers({ streams: memoryStreams(), limits: limits! }, async () => "");
    expect(create({ model: {} })).toThrow('The limit "model" must have calls or perSecond.');
    expect(create({ model: { calls: 0 } })).toThrow('The limit "model" must be a whole number');
    expect(create({ model: { perSecond: 0 } })).toThrow('"model" must have a perSecond greater');
    const { complain, swarm } = create({ model: 1 })();
    const worker = swarm.work(FAST);
    const run = await swarm.start(complain, { ...REQUEST, runId: "r", input: {} });
    expect(await run.outcome()).toMatchObject({
      result:
        'Step "label" needs "model", but the limit "model" is for tasks. Only an agent can need it.',
    });
    await worker.stop();
    const edit = agent({
      name: "edit",
      input: anyObject(),
      needs: () => ["model"],
      run: () => {},
    });
    const other = createSwarm({
      streams: memoryStreams(),
      agents: [edit],
      limits: { model: { calls: 1 } },
    });
    await expect(other.start(edit, { ...REQUEST, runId: "r", input: {} })).rejects.toThrow(
      'Agent "edit" needs "model", but the limit "model" is for calls. Only a step can need it.',
    );
  });
});
