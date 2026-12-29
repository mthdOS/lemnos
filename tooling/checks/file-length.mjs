// Fails when a source file is longer than AGENTS.md allows. Tests may be longer.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const MAX_LINES = 400;
const SOURCES = ["packages/blood/*.blood", "packages/ts/src/*.ts", "packages/rs/src/*.rs"];

const root = new URL("../../", import.meta.url);
const list = ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SOURCES];
const files = execFileSync("git", list, { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && !file.startsWith("packages/blood/tests/"));
if (files.length === 0) throw new Error("Found no source files to check.");

for (const file of files) {
  const path = new URL(file, root);
  // Git still lists a file that was deleted but not yet staged.
  if (!existsSync(path)) continue;
  const lines = readFileSync(path, "utf8").trimEnd().split("\n").length;
  if (lines <= MAX_LINES) continue;
  console.error(`${file} has ${lines} lines. Split it: the limit is ${MAX_LINES}.`);
  process.exitCode = 1;
}
