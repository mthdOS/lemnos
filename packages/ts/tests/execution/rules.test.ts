import { afterEach, describe, expect, it, vi } from "vitest";
import { capability } from "../../src/capability.ts";
import { createParade } from "../../src/parade.ts";
import { Machine } from "../../src/rules.ts";
import { memoryStore } from "../../src/store/memory.ts";
import type { ExecutionStore } from "../../src/store/store.ts";
import { baseRequest, refundSchema } from "./fixtures.ts";

/** Makes the rules fail on one type of event, as a WebAssembly trap would. */
function failOn(type: string): void {
  const step = Machine.prototype.step;
  vi.spyOn(Machine.prototype, "step").mockImplementation(function (this: never, event) {
    if ((event as { type?: string }).type === type) throw new Error("trap");
    return step.call(this, event);
  });
}

function refund(execute: () => unknown = () => "done") {
  return capability({
    name: "payments.refund",
    input: refundSchema,
    authorize: () => true,
    execute,
  });
}

describe("a fault inside the rules", () => {
  afterEach(() => vi.restoreAllMocks());

  const setup = () => {
    const execute = vi.fn(() => "done");
    const parade = createParade({ store: memoryStore() });
    return { execute, run: () => parade.execute(refund(execute), baseRequest()) };
  };

  it("rejects when nothing has run", async () => {
    const { execute, run } = setup();
    failOn("claimed");

    await expect(run()).rejects.toThrow("trap");
    expect(execute).not.toHaveBeenCalled();
  });

  it("is unknown once the action has run", async () => {
    const { execute, run } = setup();
    failOn("executed");

    const result = await run();

    expect(result.status).toBe("unknown");
    expect(result.evidence).toMatchObject({ principalId: "user_1", idempotencyKey: "key_1" });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("a store that fails while a repeat waits for the first outcome", () => {
  it("passes the store's error on", async () => {
    const lost = new Error("connection lost");
    const store: ExecutionStore = {
      claim: async () => ({ status: "existing", outcome: Promise.reject(lost) }),
      record: async () => {},
    };

    await expect(createParade({ store }).execute(refund(), baseRequest())).rejects.toBe(lost);
  });
});

describe("many requests at once", () => {
  it("has room for all of them", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const parade = createParade({ store: memoryStore() });
    const waiting = refund(() => gate);

    const results = Array.from({ length: 3_000 }, (_, index) =>
      parade.execute(waiting, baseRequest({ idempotencyKey: `key_${index}` })),
    );
    open();

    const statuses = new Set((await Promise.all(results)).map((result) => result.status));
    expect([...statuses]).toEqual(["succeeded"]);
  });
});

describe("two requests with similar names", () => {
  it.each([
    [
      { principalId: "a:b", idempotencyKey: "c" },
      { principalId: "a", idempotencyKey: "b:c" },
    ],
    [{ principalId: "a\ud800" }, { principalId: "a\udfff" }],
  ])("stay two requests: %j and %j", async (first, second) => {
    const execute = vi.fn(() => "done");
    const parade = createParade({ store: memoryStore() });

    await parade.execute(refund(execute), baseRequest(first));
    await parade.execute(refund(execute), baseRequest(second));

    expect(execute).toHaveBeenCalledTimes(2);
  });
});
