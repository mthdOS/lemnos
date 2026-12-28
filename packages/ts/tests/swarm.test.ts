import { describe, expect, it, vi } from "vitest";
import {
  agent,
  capability,
  createSwarm,
  knownFailure,
  memoryStreams,
  type Task,
  type WorkerOptions,
} from "../src/index.ts";
import { anyObject, pause } from "./swarm-fixtures.ts";

type Text = { text: string };
let runs = 0;

/** Runs one agent to the end on a single worker. */
async function runOnce<Result>(
  run: (input: Text, task: Task) => Promise<Result>,
  { budget = 100, ...options }: WorkerOptions & { budget?: number } = {},
) {
  const only = agent({ name: "only", input: anyObject<Text>(), run });
  const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
  const worker = swarm.work(options);
  const handle = await swarm.start(only, {
    runId: `run_${++runs}`,
    input: { text: "hello" },
    principalId: "user_1",
    budget,
  });
  const outcome = await handle.outcome({ signal: AbortSignal.timeout(8_000) });
  await worker.stop();
  return outcome;
}

function send(overrides: object = {}) {
  return capability({
    name: "mail.send",
    input: anyObject<Text>(),
    authorize: ({ principalId }) => principalId === "user_1",
    execute: ({ text }, { idempotencyKey }) => ({ sent: text, key: idempotencyKey }),
    ...overrides,
  });
}

describe("swarm", () => {
  it("fans out to other agents and gathers their results in order", async () => {
    const shout = agent({
      name: "shout",
      input: anyObject<Text>(),
      run: ({ text }, task) => task.step("shout", () => text.toUpperCase()),
    });
    const lead = agent({
      name: "lead",
      input: anyObject<Text>(),
      run: async ({ text }, task) => {
        const words = await task.step("split", () => text.split(" "));
        const parts = await task.delegate(
          shout,
          words.map((word) => ({ text: word })),
        );
        return parts.map((part) => (part.status === "succeeded" ? part.result : "?")).join(" ");
      },
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, shout] });
    // One worker with one place: a parent that waited in place would block it.
    const worker = swarm.work({ concurrency: 1 });
    const run = await swarm.start(lead, {
      runId: "fan-out",
      input: { text: "a b c d" },
      principalId: "user_1",
      budget: 20,
    });
    expect(await run.outcome()).toEqual({
      status: "succeeded",
      result: "A B C D",
      spent: 9,
      unknownActions: [],
    });
    await worker.stop();
  });

  it("starts a run once and refuses a different request with the same id", async () => {
    const work = vi.fn(async () => "done");
    const only = agent({ name: "only", input: anyObject<Text>(), run: work });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
    const request = { runId: "same", input: { text: "x" }, principalId: "user_1", budget: 5 };
    await swarm.start(only, request);
    const second = await swarm.start(only, request);
    const worker = swarm.work();
    expect(await second.outcome()).toMatchObject({ result: "done" });
    await expect(swarm.start(only, { ...request, budget: 6 })).rejects.toThrow("different request");
    await worker.stop();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("retries a failed step and keeps the steps before it", async () => {
    const first = vi.fn(() => "first");
    let attempts = 0;
    const outcome = await runOnce(async (_, task) => {
      const before = await task.step("first", first);
      return await task.step("flaky", () => {
        attempts += 1;
        if (attempts < 2) throw new Error("rate limited");
        return `${before} then ${attempts}`;
      });
    });
    expect(outcome).toMatchObject({ status: "succeeded", result: "first then 2" });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("replays an error that the agent caught", async () => {
    const primary = vi.fn(() => {
      throw new TypeError("primary model is down");
    });
    let attempts = 0;
    const outcome = await runOnce(async (_, task) => {
      const answer = await task
        .step("primary", primary)
        .catch((error: Error) => task.step("fallback", () => `fallback after ${error.name}`));
      return await task.step("flaky", () => {
        attempts += 1;
        if (attempts < 2) throw new Error("once");
        return answer;
      });
    });
    expect(outcome).toMatchObject({ status: "succeeded", result: "fallback after TypeError" });
    expect(primary).toHaveBeenCalledTimes(1);
  });

  it("stops the run when its budget is spent", async () => {
    let steps = 0;
    const outcome = await runOnce(
      async (_, task) => {
        for (;;) await task.step("again", () => (steps += 1));
      },
      { budget: 7 },
    );
    expect(outcome).toMatchObject({ status: "failed", spent: 7 });
    expect(outcome.status === "failed" && outcome.error.message).toContain("budget is spent");
    expect(steps).toBe(7);
  });

  it("stops a step at its time limit and tries it again", async () => {
    let attempts = 0;
    let signalled = false;
    const outcome = await runOnce(
      (_, task) =>
        task.step("slow", async () => {
          attempts += 1;
          if (attempts > 1) return "quick";
          task.signal.addEventListener("abort", () => (signalled = true));
          return await new Promise<string>(() => {});
        }),
      { stepTimeoutMs: 100 },
    );
    expect(outcome).toMatchObject({ status: "succeeded", result: "quick" });
    expect(signalled).toBe(true);
  });

  it("fails a task whose input the agent does not accept", async () => {
    const only = agent({ name: "only", input: anyObject<Text>(), run: async () => 1 });
    const lead = agent({
      name: "lead",
      input: anyObject<Text>(),
      run: async (_, task) => (await task.delegate(only, ["not an object" as never]))[0]!.status,
    });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only, lead] });
    const worker = swarm.work();
    const run = await swarm.start(lead, {
      runId: "bad",
      input: { text: "" },
      principalId: "u",
      budget: 9,
    });
    expect(await run.outcome()).toMatchObject({ result: "failed" });
    await worker.stop();
  });

  it("refuses two steps at the same time", async () => {
    const outcome = await runOnce((_, task) =>
      Promise.all([task.step("a", () => pause(20)), task.step("b", () => 2)]),
    );
    expect(outcome.status === "failed" && outcome.error.message).toContain("Await each step");
  });

  it("fails clearly when an agent takes a different path on the next attempt", async () => {
    let attempts = 0;
    const outcome = await runOnce(async (_, task) => {
      attempts += 1;
      await task.step(`attempt ${attempts}`, () => 1);
      throw new Error("try again");
    });
    expect(outcome.status === "failed" && outcome.error.message).toContain(
      'was saved as "attempt 1"',
    );
  });

  it("hands tasks back when a worker stops, and another finishes them", async () => {
    const seen: string[] = [];
    const only = agent({
      name: "only",
      input: anyObject<Text>(),
      run: async (_, task) => {
        for (const name of ["one", "two", "three"]) {
          await task.step(name, async () => {
            seen.push(name);
            await pause(50);
          });
        }
        return "done";
      },
    });
    const streams = memoryStreams();
    const swarm = createSwarm({ streams, agents: [only] });
    const first = swarm.work();
    const run = await swarm.start(only, {
      runId: "handover",
      input: { text: "" },
      principalId: "u",
      budget: 3,
    });
    await vi.waitFor(() => expect(seen).toEqual(["one"]));
    await first.stop();
    expect(seen).toEqual(["one"]);
    const second = swarm.work();
    // The budget has no room for repeating a step.
    expect(await run.outcome()).toMatchObject({ status: "succeeded", spent: 3 });
    await second.stop();
  });
});

describe("mistakes in agent code", () => {
  it("fails a task that returns while a step is still running", async () => {
    const execute = vi.fn(async () => await pause(50));
    const outcome = await runOnce(async (_, task) => {
      void task.act(send({ execute }), { text: "forgotten" });
      return "done";
    });
    expect(outcome.status === "failed" && outcome.error.message).toContain("Await each step");
    expect(outcome.unknownActions).toHaveLength(execute.mock.calls.length);
  });

  it("survives a step that throws without anyone waiting for it", async () => {
    const outcome = await runOnce(async (_, task) => {
      void task.step("free", () => 1, { cost: -1 });
      void task.step("log", () => {
        throw new Error("nobody sees this");
      });
      await pause(50);
      return "done";
    });
    expect(outcome).toMatchObject({ status: "succeeded" });
  });

  it("stops a validator that never answers at the time limit", async () => {
    const stuck = agent({
      name: "stuck",
      input: {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: (value: unknown) =>
            value === "start" && !started ? { value } : new Promise<never>(() => {}),
        },
      },
      run: () => 1,
    });
    let started = false;
    const swarm = createSwarm({ streams: memoryStreams(), agents: [stuck] });
    const run = await swarm.start(stuck, {
      runId: "stuck",
      input: "start" as never,
      principalId: "u",
      budget: 1,
    });
    started = true;
    const worker = swarm.work({ stepTimeoutMs: 30 });
    expect(await run.outcome()).toMatchObject({
      status: "failed",
      error: { name: "TimeoutError" },
    });
    await worker.stop();
  }, 15_000);

  it.each([
    ["step", (_: Text, task: Task) => task.step("big", () => 1n)],
    ["agent", async () => 1n],
  ])("says so when the result of a %s is not JSON", async (_, run) => {
    const outcome = await runOnce(run as (input: Text, task: Task) => Promise<unknown>);
    expect(outcome.status === "failed" && outcome.error.message).toContain("is not JSON");
  });

  it("accepts an input that changes when it becomes JSON", async () => {
    const only = agent({ name: "only", input: anyObject<{ at: unknown }>(), run: ({ at }) => at });
    const swarm = createSwarm({ streams: memoryStreams(), agents: [only] });
    const worker = swarm.work();
    const run = await swarm.start(only, {
      runId: "date",
      input: { at: new Date(0) },
      principalId: "u",
      budget: 1,
    });
    expect(await run.outcome()).toMatchObject({ result: "1970-01-01T00:00:00.000Z" });
    await worker.stop();
  });
});

describe("actions in a swarm", () => {
  it("runs a capability with a key that names the run, task and step", async () => {
    const outcome = await runOnce(async (_, task) => await task.act(send(), { text: "hi" }));
    expect(outcome).toMatchObject({
      result: { status: "succeeded", result: { sent: "hi", key: `run_${runs}/0/0` } },
    });
  });

  it.each([
    ["denied", { authorize: () => false }],
    ["rejected", { approval: () => true }],
    [
      "failed",
      {
        execute: () => {
          throw knownFailure(new Error("declined"));
        },
      },
    ],
    [
      "unknown",
      {
        execute: () => {
          throw new Error("connection lost");
        },
      },
    ],
  ])("reports %s to the agent", async (status, overrides) => {
    const outcome = await runOnce(async (_, task) => {
      const sent = await task.act(send(overrides), { text: "hi" });
      return {
        status: sent.status,
        isError: sent.status !== "succeeded" && sent.error instanceof Error,
      };
    });
    expect(outcome).toMatchObject({ result: { status, isError: true } });
    expect(outcome.unknownActions).toEqual(status === "unknown" ? [`run_${runs}/0/0`] : []);
  });

  it("gives the first try the same JSON input that a repeat would get", async () => {
    const seen = await runOnce(async (_, task) => {
      const sent = await task.act(send({ execute: ({ at }: { at: unknown }) => typeof at }), {
        at: new Date(0),
      });
      return sent.status === "succeeded" && sent.result;
    });
    expect(seen).toMatchObject({ result: "string" });
  });

  it.each(["not an object", { text: 1n }])("lets the agent correct input %s", async (input) => {
    const outcome = await runOnce(async (_, task) => {
      const bad = await task.act(send(), input);
      const good = await task.act(send(), { text: "hi" });
      return [bad.status, good.status];
    });
    expect(outcome).toMatchObject({ result: ["failed", "succeeded"] });
  });

  it("repeats a lost action only when the capability allows it", async () => {
    let calls = 0;
    const lossy = {
      recover: "repeat",
      execute: () => {
        calls += 1;
        if (calls === 1) throw new Error("reply lost");
        return "sent once";
      },
    };
    const outcome = await runOnce(async (_, task) => await task.act(send(lossy), { text: "hi" }));
    expect(outcome).toMatchObject({ result: { status: "succeeded", result: "sent once" } });
    expect(calls).toBe(2);
  });

  it("asks whether a lost action happened", async () => {
    const execute = vi.fn(() => {
      throw new Error("reply lost");
    });
    const recover = vi.fn(async () => ({ result: "it did" }));
    const outcome = await runOnce(
      async (_, task) => await task.act(send({ execute, recover }), { text: "hi" }),
    );
    expect(outcome).toMatchObject({ result: { status: "succeeded", result: "it did" } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledTimes(1);
  });
});
