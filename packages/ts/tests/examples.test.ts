import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { postgresUrl } from "./database.ts";

const folder = new URL("../examples/", import.meta.url);
const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));

describe.concurrent("examples", () => {
  for (const name of files) {
    const path = fileURLToPath(new URL(name, folder));
    const source = readFileSync(path, "utf8");
    const needsPostgres = source.includes("PARADE_POSTGRES_URL");
    it.skipIf(needsPostgres && postgresUrl === undefined)(
      `${name} prints what its comment says`,
      async ({ expect }) => {
        const [, promised] = /^ \* Prints:\n((?: \* {3}.*\n)+)/m.exec(source)!;
        const { stdout } = await promisify(execFile)(process.execPath, [path], {
          timeout: 50_000,
        });
        expect(stdout).toBe(promised!.replaceAll(/^ \* {3}/gm, ""));
      },
      60_000,
    );
  }

  it("are all listed in the README", () => {
    const readme = readFileSync(new URL("README.md", folder), "utf8");
    const listed = [...readme.matchAll(/\]\(([\w-]+\.ts)\)/g)].map(([, name]) => name);
    expect(listed.sort()).toEqual(files.sort());
  });
});
