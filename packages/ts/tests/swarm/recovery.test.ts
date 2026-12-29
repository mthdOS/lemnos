import { describe, expect, it, vi } from "vitest";
import {
  agent,
  capability,
  createSwarm,
  knownFailure,
  memoryStreams,
  type Task,
} from "../../src/index.ts";
import { anyObject, machineOn, pause } from "./fixtures.ts";

const FAST = { silentAfterMs: 120, onError: () => {} };

/**
 * An outside service that outlives the workers. It drops some replies after it
 * has acted, and does nothing new for a key it has seen when asked to.
 */
function outsideService() {
  const acted: { key: string; text: string }[] = [];
  return {
    acted,
    async call(key: string, text: string, ignoresRepeats: boolean): Promise<string> {
      await pause(Math.random() * 10);
      const before = acted.find((one) => one.key === key);
      if (before !== undefined && ignoresRepeats) return before.text;
      acted.push({ key, text });
      await pause(Math.random() * 10);
      if (Math.random() < 0.1) throw new Error("reply lost");
      return text;
    },
  };
}

describe("swarm recovery", () => {
  it("carries on from the last saved step after a worker dies", async () => {
    const shared = memoryStreams();
    const machine = machineOn(shared);
    const calls: string[] = [];
    let dead = false;
    const only = agent({
      name: "only",
      input: anyObject(),
      run: async (_, task) => {
        const plan = await task.step("plan", () => {
          calls.push("plan");
          return Math.random();
        });
        return await task.step("write", async () => {
          calls.push("write");
          if (!dead) {
            dead = true;
            machine.kill();
          }
          return plan;
        });
      },
    });
    const run = await createSwarm({ streams: shared, agents: [only] }).start(only, {
      runId: "one-death",
      input: {},
      principalId: "u",
      budget: 10,
    });
    createSwarm({ streams: machine.streams, agents: [only] }).work(FAST);
    const survivor = createSwarm({ streams: shared, agents: [only] });
    while (!dead) await pause(5);
    const worker = survivor.work(FAST);
    expect(await run.outcome()).toMatchObject({ status: "succeeded", spent: 3 });
    expect(calls).toEqual(["plan", "write", "write"]);
    await worker.stop();
  });

  it.each([
    ["nobody knows whether it ran", new Error("reply lost"), "unknown", ["release/0/1"]],
    ["it certainly did not run", knownFailure(new Error("refused")), "failed", []],
  ])("tells the agent when undoing fails and %s", async (_, problem, status, unknownActions) => {
    const shares: number[] = [];
    const shift = capability({
      name: "traffic.shift",
      input: anyObject<{ percent: number }>(),
      authorize: () => true,
      execute: ({ percent }) => {
        shares.push(percent);
        if (percent === 0) throw problem;
      },
    });
    const deployer = agent({
      name: "deployer",
      input: anyObject(),
      run: async (_, task) => {
        await task.act(shift, { percent: 10 });
        return (await task.act(shift, { percent: 0 })).status;
      },
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [deployer] });
    const worker = swarm.work(FAST);
    const run = await swarm.start(deployer, {
      runId: "release",
      input: {},
      principalId: "u",
      budget: 10,
    });
    expect(await run.outcome()).toMatchObject({ result: status, unknownActions });
    expect(shares).toEqual([10, 0]);
    await worker.stop();
  });

  it("leaves an action unknown when its worker died and nothing can tell", async () => {
    const shared = memoryStreams();
    const machine = machineOn(shared);
    let sent = 0;
    const send = capability({
      name: "mail.send",
      input: anyObject(),
      authorize: () => true,
      execute: () => {
        sent += 1;
        machine.kill();
      },
    });
    const only = agent({
      name: "only",
      input: anyObject(),
      run: async (_, task) => (await task.act(send, {})).status,
    });
    const run = await createSwarm({ streams: shared, agents: [only] }).start(only, {
      runId: "lost",
      input: {},
      principalId: "u",
      budget: 10,
    });
    createSwarm({ streams: machine.streams, agents: [only] }).work(FAST);
    while (sent === 0) await pause(5);
    const worker = createSwarm({ streams: shared, agents: [only] }).work(FAST);
    expect(await run.outcome()).toMatchObject({
      result: "unknown",
      unknownActions: ["lost/0/0"],
    });
    expect(sent).toBe(1);
    await worker.stop();
  });

  it("gives up on a task that takes every worker down, and lists its unknown action", async () => {
    const shared = memoryStreams();
    let machine = machineOn(shared);
    let deaths = 0;
    const send = capability({
      name: "mail.send",
      input: anyObject(),
      authorize: () => true,
      execute: () => {
        throw new Error("reply lost");
      },
    });
    const only = agent({
      name: "only",
      input: anyObject(),
      run: async (_, task) => {
        await task.act(send, {});
        await task.step("crash", () => {
          deaths += 1;
          machine.kill();
        });
      },
    });
    const run = await createSwarm({ streams: shared, agents: [only] }).start(only, {
      runId: "deadly",
      input: {},
      principalId: "u",
      budget: 100,
    });
    let over = false;
    const outcome = run.outcome().finally(() => (over = true));
    while (!over) {
      const before = deaths;
      machine = machineOn(shared);
      createSwarm({ streams: machine.streams, agents: [only] }).work({
        ...FAST,
        silentAfterMs: 40,
      });
      while (deaths === before && !over) await pause(5);
    }
    machine.kill();
    expect(await outcome).toMatchObject({
      status: "failed",
      error: { name: "WorkerLostError" },
      unknownActions: ["deadly/0/0"],
    });
    expect(deaths).toBe(10);
  }, 20_000);

  it("retries at a calm pace while the store refuses its lines", async () => {
    const shared = memoryStreams();
    let refused = 0;
    let refusing = true;
    const streams = {
      ...shared,
      append: async (stream: string, events: readonly unknown[]) => {
        if (refusing && stream.startsWith("run-")) {
          refused += 1;
          throw new Error("401");
        }
        await shared.append(stream, events);
      },
    };
    const only = agent({ name: "only", input: anyObject(), run: () => "done" });
    const run = await createSwarm({ streams: shared, agents: [only] }).start(only, {
      runId: "refused",
      input: {},
      principalId: "u",
      budget: 1,
    });
    const worker = createSwarm({ streams, agents: [only] }).work(FAST);
    await pause(300);
    expect(refused).toBe(1);
    refusing = false;
    expect(await run.outcome()).toMatchObject({ result: "done" });
    await worker.stop();
  });

  it("leaves a run with lines from a later version alone, and works on the others", async () => {
    const streams = memoryStreams();
    const echo = agent({
      name: "echo",
      input: anyObject<{ word: string }>(),
      // The cut goes through the emoji, which Rust workers could not read.
      run: ({ word }, task) => task.step("cut", () => `${word}😀`.slice(0, 4)),
    });
    const swarm = createSwarm({ streams, agents: [echo] });
    const start = (runId: string) =>
      swarm.start(echo, { runId, input: { word: "abc" }, principalId: "ana", budget: 5 });
    await start("odd");
    await streams.append("run-odd", [{ type: "from-later", op: "x" }]);
    const onError = vi.fn();
    const worker = swarm.work({ onError });
    const fine = await start("fine");
    expect(await fine.outcome({ signal: AbortSignal.timeout(8_000) })).toMatchObject({
      result: "abc\uFFFD",
    });
    expect(onError.mock.calls.map(([error]) => error.name)).toEqual(["UnreadableStreamError"]);
    await worker.stop();
  });

  it("follows nothing after stop(), even when stopped at once", async () => {
    const shared = memoryStreams();
    let following = 0;
    const streams = {
      ...shared,
      async *follow(stream: string, signal: AbortSignal) {
        following += 1;
        try {
          yield* shared.follow(stream, signal);
        } finally {
          following -= 1;
        }
      },
    };
    const only = agent({ name: "only", input: anyObject(), run: () => "done" });
    const swarm = createSwarm({ streams, agents: [only] });
    await swarm.start(only, { runId: "open", input: {}, principalId: "u", budget: 1 });
    await swarm.work(FAST).stop();
    await pause(50);
    expect(following).toBe(0);
  });

  it("never repeats an action or mixes two histories while workers keep dying", async () => {
    const shared = memoryStreams();
    const service = outsideService();
    const act = (name: string, recover: object, ignoresRepeats: boolean) =>
      capability({
        name,
        input: anyObject<{ text: string }>(),
        authorize: () => true,
        execute: ({ text }, { idempotencyKey }) =>
          service.call(idempotencyKey, text, ignoresRepeats),
        ...recover,
      });
    const actions = [
      act("repeatable", { recover: "repeat" }, true),
      act(
        "askable",
        {
          recover: async (_: unknown, { idempotencyKey }: { idempotencyKey: string }) => {
            const found = service.acted.find(({ key }) => key === idempotencyKey);
            return found && { result: found.text };
          },
        },
        false,
      ),
      act("neither", {}, false),
    ];
    const writer = agent({
      name: "writer",
      input: anyObject<{ n: number }>(),
      run: async ({ n }, task) => {
        let text = `${n}`;
        for (let i = 0; i < 3; i += 1) {
          // A different answer on every call, like a model.
          const before = text;
          text = await task.step("think", async () => {
            await pause(Math.random() * 10);
            return `${before}>${Math.random().toString(36).slice(2, 7)}`;
          });
          const sent = await task.act(actions[(n + i) % 3]!, { text });
          if (sent.status === "succeeded" && sent.result !== text) throw new Error("mixed");
        }
        return text;
      },
    });
    const lead = agent({
      name: "lead",
      input: anyObject<{ size: number }>(),
      run: async ({ size }, task: Task) => {
        const inputs = Array.from({ length: size }, (_, n) => ({ n }));
        const drafts = await task.delegate(writer, inputs);
        return drafts.map((draft) => (draft.status === "succeeded" ? draft.result : null));
      },
    });
    const agents = [lead, writer];
    const run = await createSwarm({ streams: shared, agents }).start(lead, {
      runId: "chaos",
      input: { size: 60 },
      principalId: "u",
      budget: 5_000,
    });

    const boot = () => {
      const machine = machineOn(shared);
      createSwarm({ streams: machine.streams, agents }).work({ ...FAST, concurrency: 8 });
      return machine;
    };
    const machines = Array.from({ length: 4 }, boot);
    let kills = 0;
    let over = false;
    const chaos = (async () => {
      while (!over && kills < 40) {
        await pause(60);
        const victim = Math.floor(Math.random() * machines.length);
        machines[victim]!.kill();
        machines[victim] = boot();
        kills += 1;
      }
    })();
    const outcome = await run.outcome();
    over = true;
    await chaos;
    for (const machine of machines) machine.kill();

    expect(kills).toBeGreaterThan(5);
    const results = (outcome.status === "succeeded" && outcome.result) as string[];
    expect(results).toHaveLength(60);
    expect(results.every((text, n) => text?.startsWith(`${n}>`))).toBe(true);
    const keys = service.acted.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    // Every action happened with the text its task ended up with, or is listed
    // as unknown.
    const happened = new Map(service.acted.map(({ key, text }) => [key, text]));
    for (const [n, text] of results.entries()) {
      for (const step of [1, 3, 5]) {
        const key = `chaos/0.0.${n}/${step}`;
        if (outcome.unknownActions.includes(key)) continue;
        expect(text.startsWith(happened.get(key)!)).toBe(true);
      }
    }
  }, 30_000);
});
