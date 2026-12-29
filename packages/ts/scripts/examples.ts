import { exec, execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * Runs the commands of examples/README.md as a reader would, and compares what they print. Each
 * ```bash block is a command, and the ```text block after it is what it prints.
 *
 *   bun run scripts/examples.ts [version]
 *
 * It installs the package as it was built here, or that version from npm.
 */
const [version] = process.argv.slice(2);
const root = resolve(import.meta.dirname, "..");
const folder = mkdtempSync(join(tmpdir(), "parade-examples-"));
const problems: string[] = [];

try {
  cpSync(join(root, "examples"), folder, {
    recursive: true,
    filter: (path) => !path.includes("node_modules"),
  });
  let parade = `@mthd/parade@${version}`;
  if (version === undefined) {
    const pack = ["pack", "--json", "--pack-destination", folder];
    const [packed] = JSON.parse(execFileSync("npm", pack, { cwd: root, encoding: "utf8" }));
    parade = join(folder, packed.filename);
  }
  execFileSync("npm", ["install", "--no-audit", "--no-fund", parade], {
    cwd: folder,
    stdio: "inherit",
  });

  const readme = readFileSync(join(folder, "README.md"), "utf8");
  const examples = [...readme.matchAll(/^```bash\n(.*?)^```\n\s*^```text\n(.*?)^```$/gms)];
  if (examples.length !== readme.split("```bash").length - 1) {
    throw new Error("A command in examples/README.md does not say what it prints.");
  }
  await Promise.all(
    examples.map(async ([, command, promised]) => {
      const missing = command!.match(/\$\w+/g)?.filter((name) => !process.env[name.slice(1)]);
      if (missing !== undefined && missing.length > 0) {
        console.log(`skipped, without ${missing.join(", ")}: ${command!.trim()}`);
        return;
      }
      const printed = await promisify(exec)(command!, { cwd: folder, timeout: 90_000 }).then(
        ({ stdout }) => stdout,
        (error: Error) => String(error),
      );
      if (printed === promised) console.log(`ok: ${command!.trim()}`);
      else problems.push(`${command}promises:\n${promised}\nbut prints:\n${printed}`);
    }),
  );

  // The Quickstart walks through the first example, so it must be the same program.
  const quickstart = readFileSync(join(root, "../../apps/docs/content/quickstart.mdx"), "utf8");
  if (!quickstart.includes(readFileSync(join(folder, "migrate.mjs"), "utf8"))) {
    problems.push("The Quickstart does not have the program in examples/migrate.mjs.");
  }
  for (const [, command, promised] of examples.slice(0, 2)) {
    if (!quickstart.includes(promised!)) problems.push(`The Quickstart differs for: ${command}`);
  }
} finally {
  rmSync(folder, { recursive: true });
}
if (problems.length > 0) {
  console.error(problems.join("\n\n"));
  process.exit(1);
}
