import { describe, expect, it } from "vitest";
import { MAX_FAILURES, RunState, type RunEvent } from "../src/swarm/run.ts";

const start: RunEvent = {
  type: "start",
  op: "start",
  principalId: "user_1",
  budget: 5,
  task: { agent: "lead", input: {} },
};
const claim = (op: string, replaces?: string): RunEvent => ({
  type: "claim",
  op,
  task: "0",
  worker: `worker-of-${op}`,
  ...(replaces === undefined ? {} : { replaces }),
});
const spend = (op: string, by: string, step: number, amount = 1): RunEvent => ({
  type: "spend",
  op,
  task: "0",
  claim: by,
  step,
  amount,
});
const fail = (op: string, by: string): RunEvent => ({
  type: "fail",
  op,
  task: "0",
  claim: by,
  error: { name: "Error", message: "boom" },
  final: false,
  unknownActions: [],
});
const finish = (op: string, by: string, task = "0"): RunEvent => ({
  type: "finish",
  op,
  task,
  claim: by,
  result: op,
  unknownActions: [],
});

function stateAfter(...events: RunEvent[]): { state: RunState; counted: boolean[] } {
  const state = new RunState();
  return { state, counted: events.map((event) => state.apply(event)) };
}

describe("run rules", () => {
  it("gives a task to the first claim only", () => {
    const { state, counted } = stateAfter(start, claim("a"), claim("b"));
    expect(counted).toEqual([true, true, false]);
    expect(state.holds("0", "a")).toBe(true);
  });

  it("counts a line that was written twice once", () => {
    const { state } = stateAfter(start, claim("a"), spend("s", "a", 0, 2), spend("s", "a", 0, 2));
    expect(state.spent).toBe(2);
  });

  it("ignores everything a worker writes after losing its task", () => {
    const { state, counted } = stateAfter(
      start,
      claim("a"),
      claim("b", "a"),
      spend("s", "a", 0),
      finish("f", "a"),
    );
    expect(counted.slice(3)).toEqual([false, false]);
    expect(state.spent).toBe(0);
    expect(state.outcome).toBeUndefined();
  });

  it("ignores a takeover of a claim that no longer holds the task", () => {
    const { counted } = stateAfter(start, claim("a"), claim("b", "a"), claim("c", "a"));
    expect(counted).toEqual([true, true, true, false]);
  });

  it("never lets a run spend more than its budget", () => {
    const { state, counted } = stateAfter(
      start,
      claim("a"),
      spend("1", "a", 0, 4),
      spend("2", "a", 1, 2),
      spend("3", "a", 1, 1),
    );
    expect(counted.slice(2)).toEqual([true, false, true]);
    expect(state.spent).toBe(5);
  });

  it("settles a task as failed after enough failures at one step", () => {
    const attempts = Array.from({ length: MAX_FAILURES }, (_, i) => [
      claim(`c${i}`),
      fail(`f${i}`, `c${i}`),
    ]).flat();
    const { state } = stateAfter(start, ...attempts);
    expect(state.outcome).toEqual({
      status: "failed",
      error: { name: "Error", message: "boom" },
    });
  });

  it("forgets failures once a task gets further", () => {
    const { state } = stateAfter(
      start,
      claim("a"),
      fail("f1", "a"),
      claim("b"),
      fail("f2", "b"),
      claim("c"),
      spend("s", "c", 0),
      fail("f3", "c"),
    );
    expect(state.outcome).toBeUndefined();
    expect(state.tasks.get("0")!.failures).toBe(1);
  });

  it("counts the workers a task has lost at one step, and its attempts", () => {
    const { state } = stateAfter(start, claim("a"), claim("b", "a"), claim("c", "b"));
    expect(state.tasks.get("0")).toMatchObject({ lostWorkers: 2, attempts: 3 });
    state.apply(spend("s", "c", 0));
    expect(state.tasks.get("0")).toMatchObject({ lostWorkers: 0, attempts: 3 });
  });

  it("makes a parent ready again when its last child settles", () => {
    const children = [
      { agent: "reader", input: 1 },
      { agent: "reader", input: 2 },
    ];
    const childClaim = (op: string, task: string): RunEvent => ({
      type: "claim",
      op,
      task,
      worker: "w",
    });
    const { state } = stateAfter(
      start,
      claim("a"),
      { type: "delegate", op: "d", task: "0", claim: "a", step: 0, children },
      childClaim("x", "0.0.0"),
      childClaim("y", "0.0.1"),
      finish("fx", "x", "0.0.0"),
    );
    expect(state.tasks.get("0")!.status).toBe("waiting");
    state.apply(finish("fy", "y", "0.0.1"));
    expect(state.tasks.get("0")!.status).toBe("ready");
  });
});
