import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * Compiles every TypeScript example in `content/` against the source of `packages/ts`, each as a file of its own. The
 * names that an example leaves to the reader, such as `registry`, are declared in `globals.ts`.
 *
 * An example that the page introduces with "Create `agents.ts`" gets that name, so that a later one can import it.
 *
 * A type or function that an example declares under the name of a public export must match that export, so the reference
 * cannot drift from the code. Mark a block of function signatures as ```ts signature.
 */
const root = new URL("../", import.meta.url);
const out = new URL(".examples/", root);
const entry = readFileSync(new URL("../../packages/ts/src/index.ts", root), "utf8");
const exported = new Set(
  [...entry.matchAll(/^export (?:type )?\{([^}]+)\}/gm)].flatMap(([, names]) =>
    names!.match(/\w+/g)!,
  ),
);
const documented = new Set<string>();

/** Fails to compile unless both have the same keys and can stand in for each other. */
function matches(name: string, parameters: string | undefined): string {
  const count = parameters?.split(",").length ?? 0;
  const of = count === 0 ? "" : `<${Array(count).fill("{ a: 1 }").join(", ")}>`;
  const [ours, theirs] = [`${name}${of}`, `import("@mthd/parade").${name}${of}`];
  // A key that begins with `~` carries types and does not exist at run time.
  const keys = (type: string) => `Exclude<keyof ${type}, \`~\${string}\`>`;
  return (
    `((a: ${ours}): ${theirs} => a); ((a: ${theirs}): ${ours} => a); ` +
    `((a: ${keys(ours)}): ${keys(theirs)} => a); ((a: ${keys(theirs)}): ${keys(ours)} => a);`
  );
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
let count = 0;
const pages = readdirSync(new URL("content/", root)).filter((name) => name.endsWith(".mdx"));
for (const page of pages) {
  const text = readFileSync(new URL(`content/${page}`, root), "utf8");
  const folder = new URL(`${page.replace(".mdx", "")}/`, out);
  mkdirSync(folder);
  for (const { 1: mark, 2: code, index } of text.matchAll(
    /^```ts( signature)?\n([\s\S]*?)^```$/gm,
  )) {
    const before = text.slice(0, index);
    const line = before.split("\n").length;
    const name = before.match(/Create `([\w-]+)\.ts`[^`]*$/)?.[1] ?? `line-${line}`;
    const checks: string[] = [];
    for (const [, type, parameters] of code!.matchAll(
      /^(?:export )?type (\w+)(?:<([^=]*)>)? =/gm,
    )) {
      if (!exported.has(type!)) continue;
      documented.add(type!);
      checks.push(matches(type!, parameters));
    }
    for (const [, call] of mark ? code!.matchAll(/^function (\w+)/gm) : []) {
      documented.add(call!);
      checks.push(`((a: typeof ${call}): typeof import("@mthd/parade").${call} => a);`);
      checks.push(`((a: typeof import("@mthd/parade").${call}): typeof ${call} => a);`);
    }
    const source = mark ? code!.replaceAll(/^function /gm, "declare function ") : code!;
    // The page's reader knows where Parade's names come from. The compiler has to be told.
    const own = new Set(
      code!.match(/(?<=^(?:export )?(?:type|function|const) )\w+|(?<=^import .*)\w+/gm),
    );
    const used = [...exported].filter(
      (it) => !own.has(it) && new RegExp(`\\b${it}\\b`).test(code!),
    );
    // The blank lines give each error the line number that it has in the page.
    const file = `import { ${used.join(", ")} } from "@mthd/parade";${"\n".repeat(line)}${source.trimEnd()}\n;${checks.join(" ")} export {};\n`;
    writeFileSync(new URL(`${name}.ts`, folder), file);
    count += 1;
  }
}

// The tests of the Postgres store create their table from docs/api.md, so that copy is known to work.
const table = (file: string) =>
  readFileSync(new URL(file, root), "utf8").match(/^create table[\s\S]*?^\);$/m)?.[0];
if (table("content/database.mdx") !== table("../../docs/api.md")) {
  console.error("content/database.mdx and docs/api.md create different tables.");
  process.exitCode = 1;
}

const missing = [...exported].filter((name) => !documented.has(name));
if (missing.length > 0) {
  console.error(`No page documents these exports of @mthd/parade: ${missing.join(", ")}`);
  process.exitCode = 1;
}
try {
  execFileSync("bunx", ["tsc", "-p", "checks/examples.tsconfig.json", "--pretty", "false"], {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
  });
  console.log(`${count} examples compile.`);
} catch (error) {
  const { stdout, stderr } = error as { stdout: string; stderr: string };
  console.error(
    (stdout + stderr).replaceAll(/\.examples\/([\w-]+)\/[\w-]+\.ts/g, "content/$1.mdx"),
  );
  process.exitCode = 1;
}
