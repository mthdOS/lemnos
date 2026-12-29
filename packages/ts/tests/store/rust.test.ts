import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { capability, createParade, knownFailure, postgresStore } from "../../src/index.ts";
import type { StandardSchemaV1 } from "../../src/schema.ts";
import { createDatabase, postgresUrl } from "../database.ts";

type Input = { readonly n: number; readonly text: string; readonly fails: boolean };
const anything: StandardSchemaV1<Input> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as Input }) },
};

/** The built example `store` of packages/rs. */
const rust = process.env["PARADE_RUST_STORE"];

describe.skipIf(postgresUrl === undefined || rust === undefined)("postgresStore and Rust", () => {
  let database: Awaited<ReturnType<typeof createDatabase>>;
  beforeAll(async () => {
    database = await createDatabase();
  });
  afterAll(() => database.drop());

  it("runs an action once when both languages ask at the same moment", async () => {
    const directory = mkdtempSync(join(tmpdir(), "parade-rust-"));
    const log = join(directory, "ran");
    writeFileSync(log, "");
    const inputs = Array.from({ length: 400 }, (_, n): Input => ({
      n: n + 0.1,
      text: `é😀 \u0001 "${n}" \u2028`,
      fails: n % 5 === 0,
    }));
    const parade = createParade({ store: postgresStore({ pool: database.pool }) });
    const action = capability({
      name: "race",
      input: anything,
      authorize: () => true,
      execute: async (input, { idempotencyKey }) => {
        appendFileSync(log, `${idempotencyKey} typescript\n`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (input.fails) throw knownFailure(new Error("card declined"));
        return input;
      },
    });

    const child = spawn(rust!, [postgresUrl!, database.schema, log, JSON.stringify(inputs)], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    try {
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
      const closed = once(child, "close");
      await vi.waitFor(() => expect(output).toBe("ready\n"), { timeout: 4_000 });
      child.stdin.end("go\n");
      // Rust begins with the first request and TypeScript with the last, so that both win some
      // races even if one of them is much slower.
      const backwards = await Promise.all(
        [...inputs.entries()]
          .reverse()
          .map(([n, input]) =>
            parade.execute(action, { input, principalId: "ana", idempotencyKey: `k${n}` }),
          ),
      );
      const here = backwards.reverse();
      await closed;
      const there = output.trimEnd().split("\n").slice(1);
      expect(there).toHaveLength(inputs.length);
      for (const [n, outcome] of here.entries()) {
        const id = outcome.evidence.executionId;
        expect(JSON.parse(there[n]!)).toEqual(
          outcome.status === "succeeded"
            ? { id, status: "succeeded", result: outcome.result }
            : { id, status: "failed", message: "card declined" },
        );
      }

      const ran = readFileSync(log, "utf8").trim().split("\n");
      expect(new Set(ran.map((line) => line.split(" ")[0])).size).toBe(inputs.length);
      expect(ran).toHaveLength(inputs.length);
      expect(new Set(ran.map((line) => line.split(" ")[1])).size).toBe(2);
    } finally {
      child.kill();
      rmSync(directory, { recursive: true });
    }
  });
});
