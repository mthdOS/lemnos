import { describe, expect, it } from "vitest";
import { agent, createSwarm, memoryStreams, type Streams } from "../../src/index.ts";
import { anyObject, machineOn, pause } from "./fixtures.ts";

const FAST = { silentAfterMs: 40, onError: () => {} };
const REQUEST = { principalId: "u", budget: 1_000 };

/** Notes how many are at the same place at once. */
function crowd() {
  const now = new Map<string, number>();
  const most: Record<string, number> = {};
  return {
    most,
    async visit(place: string, ms = 5) {
      now.set(place, (now.get(place) ?? 0) + 1);
      most[place] = Math.max(most[place] ?? 0, now.get(place)!);
      await pause(ms);
      now.set(place, now.get(place)! - 1);
    },
  };
}

function editors(streams: Streams, visit: (place: string) => Promise<void>) {
  const edit = agent({
    name: "edit",
    input: anyObject<{ file: string }>(),
    needs: ({ file }) => [`file:${file}`],
    run: ({ file }, task) =>
      task.step("edit", async () => {
        await Promise.all([visit(file), visit("any")]);
      }),
  });
  const lead = agent({
    name: "lead",
    input: anyObject<{ files: string[] }>(),
    run: async ({ files }, task) => {
      const edits = await task.delegate(
        edit,
        files.map((file) => ({ file })),
      );
      return edits.map(({ status }) => status);
    },
  });
  return { edit, lead, swarm: createSwarm({ streams, agents: [lead, edit], limits: { file: 1 } }) };
}

describe("a limit", () => {
  it("lets one task at a time have a key, over all workers and runs", async () => {
    const { most, visit } = crowd();
    const { lead, swarm } = editors(memoryStreams(), visit);
    const workers = [swarm.work(FAST), swarm.work(FAST)];
    const files = Array.from({ length: 20 }, (_, i) => `f${i % 4}`);
    const runs = await Promise.all(
      ["a", "b"].map((runId) => swarm.start(lead, { ...REQUEST, runId, input: { files } })),
    );
    for (const run of runs) {
      expect(await run.outcome()).toMatchObject({ result: files.map(() => "succeeded") });
    }
    const { any, ...perFile } = most;
    expect(perFile).toEqual({ f0: 1, f1: 1, f2: 1, f3: 1 });
    expect(any).toBeGreaterThan(1);
    await Promise.all(workers.map((worker) => worker.stop()));
  });

  it("counts tasks without a key together, and a place is free once its task has failed", async () => {
    const { most, visit } = crowd();
    const check = agent({
      name: "check",
      input: anyObject<{ n: number }>(),
      needs: () => ["checks"],
      run: async ({ n }, task) => {
        await task.step("check", () => visit("checks"));
        // A result that is not JSON fails at once, without more attempts.
        return n % 2 === 0 ? 1n : 1;
      },
    });
    const only = agent({
      name: "only",
      input: anyObject(),
      run: async (_, task) =>
        (await task.delegate(check, [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }])).length,
    });
    const swarm = createSwarm({
      streams: memoryStreams(),
      agents: [only, check],
      limits: { checks: 2 },
    });
    const worker = swarm.work(FAST);
    const run = await swarm.start(only, { ...REQUEST, runId: "r", input: {} });
    expect(await run.outcome()).toMatchObject({ status: "succeeded", result: 5 });
    expect(most).toEqual({ checks: 2 });
    await worker.stop();
  });

  it("holds while a task waits for its helpers", async () => {
    const { most, visit } = crowd();
    const check = agent({
      name: "check",
      input: anyObject(),
      needs: () => ["checks"],
      run: (_, task) => task.step("check", () => pause(20)),
    });
    const lead = agent({
      name: "lead",
      input: anyObject(),
      needs: () => ["file:x"],
      run: async (_, task) => {
        const visiting = visit("file", 25);
        await task.delegate(check, [{}, {}]);
        await visiting;
      },
    });
    const swarm = createSwarm({
      streams: memoryStreams(),
      agents: [lead, check],
      limits: { file: 1, checks: 1 },
    });
    const worker = swarm.work(FAST);
    const runs = await Promise.all(
      ["a", "b", "c"].map((runId) => swarm.start(lead, { ...REQUEST, runId, input: {} })),
    );
    for (const run of runs) expect(await run.outcome()).toMatchObject({ status: "succeeded" });
    expect(most).toEqual({ file: 1 });
    await worker.stop();
  });

  it("stays with a task whose worker dies, until another worker has finished it", async () => {
    const streams = memoryStreams();
    const machine = machineOn(streams);
    const order: string[] = [];
    let isFirst = true;
    const { edit, swarm } = editors(streams, async () => {});
    const { swarm: doomed } = editors(machine.streams, async () => {
      if (!isFirst) return;
      isFirst = false;
      machine.kill();
      await new Promise(() => {});
    });
    doomed.work(FAST);
    const first = await swarm.start(edit, { ...REQUEST, runId: "first", input: { file: "x" } });
    while (isFirst) await pause(1);
    const second = await swarm.start(edit, { ...REQUEST, runId: "second", input: { file: "x" } });
    const worker = swarm.work(FAST);
    await Promise.all([
      first.outcome().then(() => order.push("first")),
      second.outcome().then(() => order.push("second")),
    ]);
    expect(order).toEqual(["first", "second"]);
    await worker.stop();
  });

  it("is free again when a run has ended, for workers that start later", async () => {
    const streams = memoryStreams();
    for (const runId of ["one", "two"]) {
      const { edit, swarm } = editors(streams, async () => {});
      const worker = swarm.work(FAST);
      const run = await swarm.start(edit, { ...REQUEST, runId, input: { file: "x" } });
      expect(await run.outcome()).toMatchObject({ status: "succeeded" });
      await worker.stop();
    }
    const { events } = await streams.read("runs");
    expect(events).toContainEqual({ type: "ended", run: "two" });
  });

  it("refuses a helper that could wait for its lead forever", async () => {
    const check = agent({
      name: "check",
      input: anyObject(),
      needs: () => ["file:y"],
      run: () => {},
    });
    const lead = agent({
      name: "lead",
      input: anyObject(),
      needs: () => ["file:x"],
      run: (_, task) => task.delegate(check, [{}]).then(() => {}),
    });
    const swarm = createSwarm({
      streams: memoryStreams(),
      agents: [lead, check],
      limits: { file: 1 },
    });
    const worker = swarm.work(FAST);
    const run = await swarm.start(lead, { ...REQUEST, runId: "r", input: {} });
    const outcome = await run.outcome();
    expect(outcome.status === "failed" && outcome.error.message).toContain(
      'cannot wait for "file:y"',
    );
    await worker.stop();
  });
});

describe("the size of a limit", () => {
  it("is the one that was used first, and a worker reports another one", async () => {
    const streams = memoryStreams();
    const errors: unknown[] = [];
    const first = createSwarm({ streams, agents: [], limits: { file: 1 } }).work(FAST);
    await pause(5);
    const later = createSwarm({ streams, agents: [], limits: { file: 5 } });
    const worker = later.work({ ...FAST, onError: (error) => errors.push(error) });
    while (errors.length === 0) await pause(1);
    expect(String(errors[0])).toContain('The limit "file" is 1 tasks at once.');
    await Promise.all([first.stop(), worker.stop()]);
  });

  it("can be changed before anyone has used it, and stays so", async () => {
    const streams = memoryStreams();
    const { most, visit } = crowd();
    const { edit, lead, swarm } = editors(streams, visit);
    await swarm.setLimits({ file: 3 });
    const errors: unknown[] = [];
    const later = createSwarm({ streams, agents: [lead, edit], limits: { file: 3 } });
    const worker = later.work({ ...FAST, onError: (error) => errors.push(error) });
    const input = { files: Array.from({ length: 9 }, () => "x") };
    const run = await swarm.start(lead, { ...REQUEST, runId: "r", input });
    expect(await run.outcome()).toMatchObject({ status: "succeeded" });
    expect(most["x"]).toBe(3);
    expect(errors).toEqual([]);
    await worker.stop();
  });

  it("can only be changed to one that could work", async () => {
    const limits = { file: 1, model: { calls: 1 } };
    const swarm = createSwarm({ streams: memoryStreams(), agents: [], limits });
    await expect(swarm.setLimits({ file: 0 })).rejects.toThrow("must be a whole number");
    await expect(swarm.setLimits({ files: 2 })).rejects.toThrow('no limit "files" to change');
    await expect(swarm.setLimits({ file: { calls: 2 } })).rejects.toThrow("is for tasks");
    await expect(swarm.setLimits({ model: 2 })).rejects.toThrow("is for calls");
  });

  it("must be a whole number, under a name that can stand before a key", () => {
    const create = (limits: Record<string, number>) => () =>
      createSwarm({ streams: memoryStreams(), agents: [], limits });
    expect(create({ file: 0 })).toThrow('The limit "file" must be a whole number');
    expect(create({ file: 1.5 })).toThrow('The limit "file" must be a whole number');
    expect(create({ "a:b": 1 })).toThrow('The name of the limit "a:b"');
    expect(create({ "1": 1 })).toThrow('The name of the limit "1"');
  });

  it("is announced first in every run, so that a version without limits leaves it alone", async () => {
    const streams = memoryStreams();
    const { lead, swarm } = editors(streams, async () => {});
    await swarm.start(lead, { ...REQUEST, runId: "r", input: { files: [] } });
    const { events } = await streams.read("run-r");
    expect(events.map((event) => (event as { type: string }).type)).toEqual([
      "uses-limits",
      "start",
    ]);
  });

  it("must be given to a swarm that creates tasks with needs", async () => {
    const { edit } = editors(memoryStreams(), async () => {});
    const swarm = createSwarm({ streams: memoryStreams(), agents: [edit] });
    await expect(
      swarm.start(edit, { ...REQUEST, runId: "r", input: { file: "x" } }),
    ).rejects.toThrow('Agent "edit" needs "file:x", but createSwarm() was given no limit "file".');
  });
});
