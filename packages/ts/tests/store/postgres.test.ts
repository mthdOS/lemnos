import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { capability, createParade, knownFailure, postgresStore } from "../../src/index.ts";
import type { PostgresOptions } from "../../src/index.ts";
import type { StandardSchemaV1 } from "../../src/schema.ts";
import { createDatabase, postgresUrl } from "../database.ts";

const anything: StandardSchemaV1 = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) },
};

describe.skipIf(postgresUrl === undefined)("postgresStore", () => {
  let database: Awaited<ReturnType<typeof createDatabase>>;
  beforeAll(async () => {
    database = await createDatabase();
  });
  afterAll(() => database.drop());
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(execute: () => unknown, pool: PostgresOptions["pool"] = database.pool) {
    const action = capability({
      name: "email.send",
      input: anything,
      authorize: () => true,
      execute,
    });
    const parade = createParade({ store: postgresStore({ pool }) });
    return (idempotencyKey: string, { principalId = "user_1", input = {} as unknown } = {}) =>
      parade.execute(action, { input, principalId, idempotencyKey });
  }
  const setAlive = (key: string, seconds: number) =>
    database.pool.query(
      "update parade_executions set alive_until = now() + make_interval(secs => $2) where idempotency_key = $1",
      [key, seconds],
    );
  const silence = (key: string) => setAlive(key, -1);
  const secondsLeft = async (key: string): Promise<number> => {
    const { rows } = await database.pool.query(
      "select extract(epoch from alive_until - now())::float8 as left from parade_executions where idempotency_key = $1",
      [key],
    );
    return rows[0].left;
  };
  const within = (ms: number, outcome: Promise<unknown>) =>
    Promise.race([
      outcome,
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), ms)),
    ]);

  it("runs an action once when many processes ask at the same moment", async () => {
    let runs = 0;
    const pools = Array.from({ length: 4 }, database.connect);
    const callers = pools.map((pool) =>
      setup(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { run: ++runs };
      }, pool),
    );
    const outcomes = await Promise.all(
      Array.from({ length: 80 }, (_, i) => callers[i % 4]!(`race_${i % 5}`)),
    );
    await Promise.all(pools.map((pool) => pool.end()));
    expect(runs).toBe(5);
    expect(outcomes.every(({ status }) => status === "succeeded")).toBe(true);
    for (let key = 0; key < 5; key++) {
      const same = outcomes.filter((_, i) => i % 5 === key);
      expect(new Set(same.map((outcome) => JSON.stringify(outcome))).size).toBe(1);
    }
  });

  it("reports `unknown`, and does not run again, after the process was killed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "parade-store-"));
    const log = join(directory, "sent");
    try {
      const child = fork(new URL("worker.mjs", import.meta.url), [
        postgresUrl!,
        database.schema,
        log,
      ]);
      await once(child, "message");
      child.kill("SIGKILL");
      await once(child, "exit");

      const execute = vi.fn();
      const send = setup(execute);
      const waiting = send("email_1");
      expect(await within(300, waiting)).toBe("still waiting");
      await silence("email_1");
      expect(await waiting).toMatchObject({
        status: "unknown",
        error: { message: expect.stringContaining("may have happened") },
      });
      expect((await send("email_1")).status).toBe("unknown");
      expect(execute).not.toHaveBeenCalled();
      expect(readFileSync(log, "utf8")).toBe("sent\n");
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it("says that its own actions are alive, and only those, until they are done", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const finish: (() => void)[] = [];
    const run = () => new Promise<void>((resolve) => finish.push(resolve));
    const send = setup(run);
    const outcomes = [send("long_1"), send("long_2"), setup(run)("elsewhere")];
    await vi.waitFor(() => expect(finish).toHaveLength(3));
    expect(await secondsLeft("long_1")).toBeGreaterThan(25);

    const { rows } = await database.pool.query(
      `insert into parade_executions
        (execution_id, capability, principal_id, idempotency_key, input_hash, alive_until)
        values (gen_random_uuid(), 'x', 'x', 'dead', 'x', now() - interval '1 second')
        returning execution_id`,
    );
    expect(rows).toHaveLength(1);
    await Promise.all([silence("long_1"), silence("long_2")]);
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(async () => {
      expect(await secondsLeft("long_1")).toBeGreaterThan(25);
      expect(await secondsLeft("long_2")).toBeGreaterThan(25);
    });
    expect(await secondsLeft("dead")).toBeLessThan(0);
    finish.forEach((done) => done());
    await Promise.all(outcomes);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("survives a database that does not take the sign of life", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const failed = vi.fn();
    let finish!: () => void;
    const send = setup(() => new Promise<void>((resolve) => (finish = resolve)), {
      query: async (text, values) => {
        if (!text.includes("json_array")) return database.pool.query(text, values);
        failed();
        throw new Error("connection lost");
      },
    });
    const outcome = send("no_sign");
    await vi.waitFor(() => expect(finish).toBeDefined());
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    finish();
    // Vitest fails the run on an unhandled rejection.
    expect((await outcome).status).toBe("succeeded");
  });

  it("still saves the outcome of a process that was only silent", async () => {
    let finish!: (value: string) => void;
    const send = setup(() => new Promise<string>((resolve) => (finish = resolve)));
    const outcome = send("slow");
    await vi.waitFor(() => expect(finish).toBeDefined());
    await silence("slow");
    const other = setup(() => "never");
    expect((await other("slow")).status).toBe("unknown");
    finish("done");
    expect(await outcome).toMatchObject({ status: "succeeded", result: "done" });
    expect(await other("slow")).toMatchObject({ status: "succeeded", result: "done" });
  });

  it("gives a repeated request the saved error", async () => {
    const send = setup(() => {
      throw knownFailure(new RangeError("card \u0000 declined"));
    });
    await send("declined");
    const repeated = await setup(() => "never")("declined");
    expect(repeated).toMatchObject({
      status: "failed",
      error: { name: "RangeError", message: "card \u0000 declined" },
    });
  });

  it("keeps an action that returns nothing as succeeded", async () => {
    await setup(() => undefined)("nothing");
    const repeated = await setup(() => "never")("nothing");
    expect(repeated.status === "succeeded" && repeated.result).toBe(undefined);
  });

  it("reports `unknown` at once when the result cannot be saved", async () => {
    expect((await setup(() => 1n)("bigint")).status).toBe("unknown");
    expect(await setup(() => "never")("bigint")).toMatchObject({
      status: "unknown",
      error: { message: expect.stringContaining("cannot be saved as JSON") },
    });
  });

  it("saves the outcome in spite of a short outage, also when only the reply is lost", async () => {
    let left = 4;
    const execute = vi.fn(() => "sent");
    const send = setup(execute, {
      query: async (text, values) => {
        if (!text.includes("set status") || left-- <= 0) return database.pool.query(text, values);
        if (left < 2) await database.pool.query(text, values);
        throw new Error("connection lost");
      },
    });
    expect(await send("outage")).toMatchObject({ status: "succeeded", result: "sent" });
    expect(await send("outage")).toMatchObject({ status: "succeeded", result: "sent" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("goes on waiting for another process when a read fails", async () => {
    let finish!: () => void;
    const outcome = setup(() => new Promise<void>((resolve) => (finish = resolve)))("read");
    await vi.waitFor(() => expect(finish).toBeDefined());
    let reads = 0;
    const waiting = setup(() => "never", {
      query: async (text, values) => {
        if (text.includes("is_silent") && ++reads > 1 && reads < 4) throw new Error("lost");
        return database.pool.query(text, values);
      },
    })("read");
    await vi.waitFor(() => expect(reads).toBeGreaterThan(3));
    finish();
    expect((await waiting).status).toBe("succeeded");
    await outcome;
  });

  it("runs once when the answer to its claim is lost, also while others ask", async () => {
    let isLost = false;
    const execute = vi.fn(() => "sent");
    const send = setup(execute, {
      query: async (text, values) => {
        const answer = await database.pool.query(text, values);
        if (isLost || !text.includes("insert")) return answer;
        isLost = true;
        throw new Error("Connection terminated unexpectedly");
      },
    });
    const first = send("claim");
    await vi.waitFor(() => expect(isLost).toBe(true));
    const other = setup(execute)("claim");
    expect(await first).toMatchObject({ status: "succeeded", result: "sent" });
    expect(await other).toMatchObject({ status: "succeeded", result: "sent" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a query that never gets an answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const execute = vi.fn();
    const refused = expect(
      setup(execute, { query: () => new Promise(() => {}) })("hang"),
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining("within 10 seconds") } });
    // The first query, the pause after it, and the last query.
    for (const ms of [10_000, 50, 10_000]) {
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), { interval: 1 });
      vi.advanceTimersByTime(ms);
    }
    await refused;
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not take another request's record for the one it waits for", async () => {
    let finish!: () => void;
    const outcome = setup(() => new Promise<void>((resolve) => (finish = resolve)))("deleted");
    await vi.waitFor(() => expect(finish).toBeDefined());
    const waiting = setup(() => "never")("deleted");
    await within(200, waiting);
    await database.pool.query("delete from parade_executions where idempotency_key = 'deleted'");
    await setup(() => "second")("deleted");
    expect(await waiting).toMatchObject({
      status: "unknown",
      error: { message: expect.stringContaining("deleted") },
    });
    finish();
    expect((await outcome).status).toBe("unknown");
  });

  it("answers with what a person saved by hand", async () => {
    await setup(() => {
      throw new Error("timeout");
    })("by_hand");
    const settle = (status: string, value: string | null) =>
      database.pool.query(
        "update parade_executions set status = $1, value = $2 where idempotency_key = 'by_hand'",
        [status, value],
      );
    await settle("succeeded", '{"refundId": "re_123"}');
    const send = setup(() => "never");
    expect(await send("by_hand")).toMatchObject({
      status: "succeeded",
      result: { refundId: "re_123" },
    });
    await settle("failed", null);
    expect((await send("by_hand")).status).toBe("failed");
    await expect(settle("sucess", null)).rejects.toThrow(/check constraint/);
  });

  it("runs nothing when the claim cannot be saved", async () => {
    const execute = vi.fn();
    const refused = Object.assign(new Error("no such table"), { code: "42P01" });
    const send = setup(execute, { query: () => Promise.reject(refused) });
    await expect(send("refused")).rejects.toThrow(/failed to claim/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses names that Postgres would change", async () => {
    const execute = vi.fn();
    const send = setup(execute);
    for (const principalId of ["a\u0000", "a\ud800"]) {
      await expect(send("odd", { principalId })).rejects.toThrow(/failed to claim/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("stores a hash instead of the input", async () => {
    await setup(() => "ran")("private", { input: { card: "4242-secret" } });
    const { rows } = await database.pool.query(
      "select * from parade_executions where idempotency_key = 'private'",
    );
    expect(JSON.stringify(rows)).not.toContain("4242");
    expect(rows[0].input_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
