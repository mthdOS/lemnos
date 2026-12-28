import { describe, expect, it, vi } from "vitest";
import { capability, knownFailure, memoryStreams, type Streams } from "../src/index.ts";
import { act } from "../src/swarm/act.ts";
import { TaskLog } from "../src/swarm/task-log.ts";
import { anyObject } from "./swarm-fixtures.ts";

/**
 * A worker that was frozen can wake up and carry on beside the one that took
 * its task. These tests play both workers on one task's stream.
 */

type Text = { text: string };

async function workerOn(streams: Streams, attempt: number) {
  const log = new TaskLog({ streams, run: "run", task: "0", attempt, onFailure: () => {} });
  await log.begin();
  return {
    log,
    act: (
      send: ReturnType<typeof capability<ReturnType<typeof anyObject<Text>>, unknown>>,
      text: string,
    ) =>
      act({
        log,
        index: 0,
        capability: send,
        input: { text },
        principalId: "user_1",
        idempotencyKey: "run/0/0",
        signal: new AbortController().signal,
      }),
  };
}

const step = (index: number, result: string) =>
  ({ type: "step", index, name: `step ${index}`, result }) as const;

describe("two workers on one task", () => {
  it("lets only the latest attempt start an action", async () => {
    const execute = vi.fn(async ({ text }: Text) => text);
    const send = capability({
      name: "mail.send",
      input: anyObject<Text>(),
      authorize: () => true,
      execute,
    });
    const streams = memoryStreams();
    const [stale, latest] = [await workerOn(streams, 1), await workerOn(streams, 2)];
    await expect(stale.act(send, "stale")).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(await latest.act(send, "latest")).toMatchObject({ result: "latest" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("ignores an attempt that begins after a later one", async () => {
    const streams = memoryStreams();
    const latest = await workerOn(streams, 2);
    await expect(workerOn(streams, 1)).rejects.toThrow("later attempt");
    await latest.log.append(step(0, "latest"));
    expect(latest.log.steps).toHaveLength(1);
  });

  it("never runs an action again without a way to recover it", async () => {
    const execute = vi.fn(async () => await new Promise<never>(() => {}));
    const send = capability({
      name: "mail.send",
      input: anyObject<Text>(),
      authorize: () => true,
      execute,
    });
    const streams = memoryStreams();
    void (await workerOn(streams, 1)).act(send, "x");
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    expect(await (await workerOn(streams, 2)).act(send, "x")).toMatchObject({ status: "unknown" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("repeats an action with the input that was recorded first", async () => {
    const inputs: string[] = [];
    const send = capability({
      name: "mail.send",
      input: anyObject<Text>(),
      authorize: () => true,
      recover: "repeat",
      execute: async ({ text }) => {
        inputs.push(text);
        return inputs.length === 1 ? await new Promise<string>(() => {}) : text;
      },
    });
    const streams = memoryStreams();
    void (await workerOn(streams, 1)).act(send, "first");
    await vi.waitFor(() => expect(inputs).toHaveLength(1));
    const result = await (await workerOn(streams, 2)).act(send, "second");
    expect(result).toMatchObject({ status: "succeeded", result: "first" });
    expect(inputs).toEqual(["first", "first"]);
  });

  it.each(["refused", "known to have failed"])(
    "does not report a repeat that was %s as an action that never happened",
    async (reason) => {
      let allowed = true;
      const execute = vi.fn(async () => {
        if (allowed) return await new Promise<never>(() => {});
        throw knownFailure(new Error("nothing was sent"));
      });
      const send = capability({
        name: "mail.send",
        input: anyObject<Text>(),
        authorize: () => allowed || reason !== "refused",
        recover: "repeat",
        execute,
      });
      const streams = memoryStreams();
      void (await workerOn(streams, 1)).act(send, "x");
      await vi.waitFor(() => expect(execute).toHaveBeenCalled());
      allowed = false;
      expect(await (await workerOn(streams, 2)).act(send, "x")).toMatchObject({
        status: "unknown",
      });
    },
    15_000,
  );

  it("replaces unknown with a real answer that arrives late, never the reverse", async () => {
    let reply!: (value: string) => void;
    const execute = vi.fn(() => new Promise<string>((resolve) => (reply = resolve)));
    const send = capability({
      name: "mail.send",
      input: anyObject<Text>(),
      authorize: () => true,
      execute,
    });
    const streams = memoryStreams();
    const slow = (await workerOn(streams, 1)).act(send, "x").catch(() => {});
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    const next = await workerOn(streams, 2);
    expect(await next.act(send, "x")).toMatchObject({ status: "unknown" });
    reply("sent");
    await slow;
    expect(await (await workerOn(streams, 3)).act(send, "x")).toMatchObject({
      status: "succeeded",
    });
  });

  it("does not let a late refusal hide that a repeat may have happened", async () => {
    let refuse!: (allowed: boolean) => void;
    const authorize = vi
      .fn<() => boolean | Promise<boolean>>(() => true)
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (refuse = resolve)));
    const send = capability({
      name: "mail.send",
      input: anyObject<Text>(),
      authorize,
      recover: "repeat",
      execute: () => {
        throw new Error("reply lost");
      },
    });
    const streams = memoryStreams();
    const slow = (await workerOn(streams, 1)).act(send, "x").catch(() => {});
    await vi.waitFor(() => expect(authorize).toHaveBeenCalled());
    const next = await workerOn(streams, 2);
    expect(await next.act(send, "x")).toMatchObject({ status: "unknown" });
    refuse(false);
    await slow;
    expect((await workerOn(streams, 3)).log.unknownActions()).toEqual([0]);
  }, 15_000);

  it("keeps one history when both save steps", async () => {
    const streams = memoryStreams();
    const stale = await workerOn(streams, 1);
    await stale.log.append(step(0, "before the takeover"));
    const latest = await workerOn(streams, 2);
    await expect(stale.log.append(step(1, "stale"))).rejects.toThrow("later attempt");
    await latest.log.append(step(1, "latest"));
    const reader = await workerOn(streams, 3);
    expect(reader.log.steps.map(({ result }) => result)).toEqual(["before the takeover", "latest"]);
  });
});
