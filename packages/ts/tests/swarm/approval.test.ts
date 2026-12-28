import { describe, expect, it, vi } from "vitest";
import {
  agent,
  capability,
  createSwarm,
  memoryStreams,
  type Streams,
  type SwarmApproveHandler,
} from "../../src/index.ts";
import { anyObject, machineOn, pause } from "./fixtures.ts";

type Refund = { amount: number };

/** A swarm whose only action needs approval, and everything it did. */
function refunds(
  approve?: SwarmApproveHandler,
  streams: Streams = memoryStreams(),
  canRepeat = true,
) {
  const authorize = vi.fn(() => true);
  const execute = vi.fn(({ amount }: Refund) => ({ refunded: amount }));
  const refund = capability({
    name: "payments.refund",
    input: anyObject<Refund>(),
    authorize,
    approval: () => true,
    execute,
    ...(canRepeat ? { recover: "repeat" as const } : {}),
  });
  const clerk = agent({
    name: "clerk",
    input: anyObject<Refund>(),
    run: async (input, task) => {
      const { status } = await task.act(refund, input);
      return status;
    },
  });
  const swarmOn = (on: Streams) =>
    createSwarm({ streams: on, agents: [clerk], ...(approve === undefined ? {} : { approve }) });
  const swarm = swarmOn(streams);
  const start = () =>
    swarm.start(clerk, { runId: "run", input: { amount: 700 }, principalId: "ana", budget: 5 });
  return { streams, authorize, execute, swarm, swarmOn, start };
}

/** Leaves every decision for later, and tells which ones it was asked for. */
function pendingApprover(expiresInMs?: number) {
  const ids: string[] = [];
  const approve: SwarmApproveHandler = ({ approvalId }) => {
    ids.push(approvalId);
    return { pending: true, ...(expiresInMs === undefined ? {} : { expiresInMs }) };
  };
  return { approve, ids };
}

const soon = () => ({ signal: AbortSignal.timeout(8_000) });

describe("approval in a swarm", () => {
  it.each([
    [true, "succeeded", 1],
    [false, "rejected", 0],
  ])("uses an answer of %s given at once", async (approved, status, times) => {
    const { swarm, start, execute } = refunds(() => ({ approved }));
    const worker = swarm.work();
    expect(await (await start()).outcome(soon())).toMatchObject({ result: status });
    expect(execute).toHaveBeenCalledTimes(times);
    await worker.stop();
  });

  it("repeats a lost action without asking again after a yes given at once", async () => {
    const streams = memoryStreams();
    const machine = machineOn(streams);
    const approve = vi.fn(() => ({ approved: true }));
    const { swarmOn, start, execute } = refunds(approve, streams);
    execute.mockImplementationOnce(({ amount }) => {
      machine.kill();
      return { refunded: amount };
    });
    swarmOn(machine.streams).work({ silentAfterMs: 200 });
    const run = await start();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const worker = swarmOn(streams).work({ silentAfterMs: 200 });
    expect(await run.outcome(soon())).toMatchObject({ result: "succeeded", unknownActions: [] });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(1);
    await worker.stop();
  });

  it("shows the approver what will run", async () => {
    const approve = vi.fn(() => ({ approved: true }));
    const { swarm, start } = refunds(approve);
    const worker = swarm.work();
    await (await start()).outcome(soon());
    expect(approve).toHaveBeenCalledExactlyOnceWith({
      capability: "payments.refund",
      principalId: "ana",
      input: { amount: 700 },
      idempotencyKey: "run/0/0",
      approvalId: expect.stringMatching(/^run\/0\/0\/.+/),
    });
    await worker.stop();
  });

  it("waits without a worker, and authorizes again after a yes", async () => {
    const { approve, ids } = pendingApprover();
    const { streams, swarm, swarmOn, start, authorize, execute } = refunds(approve);
    const first = swarmOn(streams).work();
    const run = await start();
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    await first.stop();
    expect(await swarm.decide({ approvalId: ids[0]!, approved: true })).toEqual({ approved: true });
    expect(execute).not.toHaveBeenCalled();

    authorize.mockReturnValueOnce(false);
    const second = swarmOn(streams).work();
    expect(await run.outcome(soon())).toMatchObject({ result: "denied", unknownActions: [] });
    expect(execute).not.toHaveBeenCalled();
    await second.stop();
  });

  it("runs once after a yes, and later answers change nothing", async () => {
    const { approve, ids } = pendingApprover();
    const { swarm, start, execute } = refunds(approve);
    const worker = swarm.work();
    const run = await start();
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const [approvalId] = ids as [string];
    expect(await swarm.decide({ approvalId, approved: true })).toEqual({ approved: true });
    expect(await swarm.decide({ approvalId, approved: false })).toEqual({ approved: true });
    expect(await run.outcome(soon())).toMatchObject({ result: "succeeded" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(ids).toHaveLength(1);
    await worker.stop();
  });

  it("rejects when nobody answers in time", async () => {
    const { approve, ids } = pendingApprover(200);
    const { swarm, start, execute } = refunds(approve);
    const worker = swarm.work({ silentAfterMs: 200 });
    expect(await (await start()).outcome(soon())).toMatchObject({ result: "rejected" });
    expect(await swarm.decide({ approvalId: ids[0]!, approved: true })).toEqual({
      approved: false,
    });
    expect(execute).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("asks again with the same ID when a worker dies while asking", async () => {
    const streams = memoryStreams();
    const { approve, ids } = pendingApprover();
    const machine = machineOn(streams);
    const dying: SwarmApproveHandler = (request) => {
      ids.push(request.approvalId);
      machine.kill();
      return { pending: true };
    };
    refunds(dying).swarmOn(machine.streams).work({ silentAfterMs: 200 });
    const { swarm, start, execute } = refunds(approve, streams);
    const run = await start();
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const worker = swarm.work({ silentAfterMs: 200 });
    await vi.waitFor(() => expect(ids).toHaveLength(2), 5_000);
    expect(ids[1]).toBe(ids[0]);
    await swarm.decide({ approvalId: ids[0]!, approved: true });
    expect(await run.outcome(soon())).toMatchObject({ result: "succeeded", unknownActions: [] });
    expect(execute).toHaveBeenCalledTimes(1);
    await worker.stop();
  });

  it("does not use a yes for an input that a new version of the schema made", async () => {
    const streams = memoryStreams();
    const machine = machineOn(streams);
    const { approve, ids } = pendingApprover();
    const execute = vi.fn();
    const version = (factor: number, on: Streams, ask: SwarmApproveHandler) => {
      const refund = capability({
        name: "payments.refund",
        input: {
          "~standard": {
            version: 1 as const,
            vendor: "test",
            validate: (value: unknown) => ({
              value: { amount: (value as Refund).amount * factor },
            }),
            types: undefined as unknown as { input: Refund; output: Refund },
          },
        },
        authorize: () => true,
        approval: () => true,
        execute,
      });
      const clerk = agent({
        name: "clerk",
        input: anyObject<Refund>(),
        run: async (input, task) => (await task.act(refund, input)).status,
      });
      return { clerk, swarm: createSwarm({ streams: on, agents: [clerk], approve: ask }) };
    };
    const old = version(1, machine.streams, ({ approvalId }) => {
      ids.push(approvalId);
      machine.kill();
      return { pending: true };
    });
    old.swarm.work({ silentAfterMs: 200 });
    const { clerk, swarm } = version(100, streams, approve);
    const request = { runId: "run", input: { amount: 5 }, principalId: "ana", budget: 5 };
    const run = await swarm.start(clerk, request);
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const worker = swarm.work({ silentAfterMs: 200 });
    expect(await run.outcome(soon())).toMatchObject({ result: "rejected", unknownActions: [] });
    expect(ids).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    await worker.stop();
  });

  it.each([true, false])("keeps an answer of %s that came before the wait", async (approved) => {
    const streams = memoryStreams();
    const { approve, ids } = pendingApprover(50);
    let save = () => {};
    const slow: Streams = {
      append: async (stream, events) => {
        if ((events[0] as { type: string }).type === "wait") {
          await new Promise<void>((resolve) => (save = resolve));
        }
        await streams.append(stream, events);
      },
      read: streams.read,
      follow: streams.follow,
    };
    const { swarm, start, execute } = refunds(approve, slow);
    const worker = swarm.work();
    const run = await start();
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const [approvalId] = ids as [string];
    await pause(100);
    expect(await swarm.decide({ approvalId, approved })).toEqual({ approved });
    save();
    const result = approved ? "succeeded" : "rejected";
    expect(await run.outcome(soon())).toMatchObject({ result });
    expect(await swarm.decide({ approvalId, approved: !approved })).toEqual({ approved });
    expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
    await worker.stop();
  });

  it("runs after a yes when the line that started the action is saved twice", async () => {
    const streams = memoryStreams();
    const { approve, ids } = pendingApprover();
    let copy: (() => Promise<void>) | undefined;
    const twice: Streams = {
      append: async (stream, events) => {
        await streams.append(stream, events);
        if ((events[0] as { type: string }).type === "action-start") {
          copy ??= () => streams.append(stream, events);
        }
      },
      read: streams.read,
      follow: streams.follow,
    };
    const { swarm, start, execute } = refunds(approve, twice, false);
    const worker = swarm.work();
    const run = await start();
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    await copy!();
    await swarm.decide({ approvalId: ids[0]!, approved: true });
    expect(await run.outcome(soon())).toMatchObject({ result: "succeeded", unknownActions: [] });
    expect(execute).toHaveBeenCalledTimes(1);
    await worker.stop();
  });

  it("ignores an approver that answers after its time limit", async () => {
    let calls = 0;
    const { swarm, start, execute } = refunds(async () => {
      calls += 1;
      if (calls > 1) return { approved: false };
      await pause(300);
      return { approved: true };
    });
    const worker = swarm.work({ stepTimeoutMs: 100 });
    expect(await (await start()).outcome(soon())).toMatchObject({ result: "rejected" });
    expect(execute).not.toHaveBeenCalled();
    await worker.stop();
  });

  it.each([
    ["nothing", undefined],
    ["a time limit that is not a number", { pending: true, expiresInMs: "soon" }],
  ])("rejects when approve() returns %s", async (_, decision) => {
    const { swarm, start, execute } = refunds(() => decision as never);
    const worker = swarm.work();
    expect(await (await start()).outcome(soon())).toMatchObject({ result: "rejected" });
    expect(execute).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("refuses answers that belong to nothing", async () => {
    const { swarm } = refunds();
    await expect(swarm.decide({ approvalId: "run/0/0/x", approved: true })).rejects.toThrow(
      'There is no run "run".',
    );
    await expect(swarm.decide({ approvalId: "run", approved: true })).rejects.toThrow("approvalId");
    await expect(swarm.decide({ approvalId: "a/0/0/x", approved: "yes" as never })).rejects.toThrow(
      "true or false",
    );
  });
});
