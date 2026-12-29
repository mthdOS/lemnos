import { describe, expect, it } from "vitest";
import { agent, createSwarm, memoryStreams, tryLater } from "../../src/index.ts";
import { anyObject, pause } from "./fixtures.ts";

const FAST = { silentAfterMs: 40, onError: () => {} };
const REQUEST = { input: {}, principalId: "u" };

describe("a step that cannot be done yet", () => {
  it("runs again later, without failing or costing anything", async () => {
    let calls = 0;
    const only = agent({
      name: "only",
      input: anyObject(),
      // Three failures would end the task, and the budget pays for one call.
      run: (_, task) =>
        task.step("ask", () => {
          calls += 1;
          if (calls <= 5) throw tryLater(new Error("busy"), { afterMs: 5 });
          return "answer";
        }),
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
    const worker = swarm.work(FAST);
    const run = await swarm.start(only, { ...REQUEST, runId: "busy", budget: 1 });
    expect(await run.outcome()).toMatchObject({ status: "succeeded", result: "answer", spent: 1 });
    expect(calls).toBe(6);
    await worker.stop();
  });

  it("leaves its worker free for other tasks, and waits long enough", async () => {
    let askedAt = 0;
    const waiting = agent({
      name: "waiting",
      input: anyObject(),
      run: (_, task) =>
        task.step("ask", () => {
          if (askedAt > 0) return Date.now() - askedAt;
          askedAt = Date.now();
          throw tryLater(new Error("busy"), { afterMs: 300 });
        }),
    });
    const other = agent({ name: "other", input: anyObject(), run: () => Date.now() });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [waiting, other] });
    const worker = swarm.work({ ...FAST, concurrency: 1 });
    const first = await swarm.start(waiting, { ...REQUEST, runId: "first", budget: 5 });
    while (askedAt === 0) await pause(1);
    const second = await swarm.start(other, { ...REQUEST, runId: "second", budget: 5 });
    const [waited, ended] = await Promise.all([first.outcome(), second.outcome()]);
    expect(waited).toMatchObject({ status: "succeeded" });
    expect((waited as { result: number }).result).toBeGreaterThanOrEqual(300);
    expect((ended as { result: number }).result).toBeLessThan(askedAt + 300);
    await worker.stop();
  });

  it("throws the reason once it was put off for long enough, so the agent can go on", async () => {
    const reason = new RangeError("busy");
    const only = agent({
      name: "only",
      input: anyObject(),
      run: async (_, task) => {
        try {
          return await task.step("ask", () => {
            throw tryLater(reason, { afterMs: 10, forAtMostMs: 60 });
          });
        } catch (error) {
          return (error as Error).name;
        }
      },
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
    const worker = swarm.work(FAST);
    const run = await swarm.start(only, { ...REQUEST, runId: "too-long", budget: 5 });
    expect(await run.outcome()).toMatchObject({ status: "succeeded", result: "RangeError" });
    await worker.stop();
  });

  it("fails its task if the agent does not catch the reason", async () => {
    const only = agent({
      name: "only",
      input: anyObject(),
      run: (_, task) =>
        task.step("ask", () => {
          throw tryLater(new Error("busy"), { afterMs: 0, forAtMostMs: 0 });
        }),
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
    const worker = swarm.work(FAST);
    const run = await swarm.start(only, { ...REQUEST, runId: "fails", budget: 5 });
    const outcome = await run.outcome();
    expect(outcome.status === "failed" && outcome.error.message).toBe("busy");
    await worker.stop();
  }, 20_000);

  it("refuses a time that is not a number", () => {
    expect(() => tryLater("busy", { afterMs: Number.NaN })).toThrow("afterMs");
    expect(() => tryLater("busy", { afterMs: 1, forAtMostMs: -1 })).toThrow("forAtMostMs");
  });
});
