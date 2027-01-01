// Compiles packages/blood to WebAssembly and puts it where the TypeScript and Rust packages load it.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const out = new URL("packages/ts/rules/", root);
const wasm = fileURLToPath(new URL("rules.wasm", out));

mkdirSync(out, { recursive: true });
// The package only builds once the library that its tests use is there.
execFileSync("blood", ["pkg", "fetch"], { cwd: new URL("packages/blood/", root), stdio: "inherit" });
execFileSync(
  "blood",
  ["build", "parade", "--release", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", wasm],
  { cwd: new URL("packages/blood/", root), stdio: "inherit" },
);
const base64 = readFileSync(wasm).toString("base64");
const files = {
  "embedded.mjs": `export default () => new WebAssembly.Module(Uint8Array.from(atob("${base64}"), (c) => c.charCodeAt(0)));\n`,
  // Cloudflare Workers refuses to compile bytes at run time, and only takes a module that it was deployed with.
  "workers.mjs": 'import rules from "./rules.wasm";\nexport default () => rules;\n',
  "rules.d.mts": "export default function compile(): WebAssembly.Module;\n",
};
for (const [name, text] of Object.entries(files)) writeFileSync(new URL(name, out), text);
copyFileSync(wasm, new URL("packages/rs/rules.wasm", root));

// The module contains parts of Blood's standard library, whose licenses ask for these texts.
const compiler = execFileSync("sh", ["-c", "command -v blood"], { encoding: "utf8" }).trim();
const licenses = ["LICENSE", "THIRD-PARTY-NOTICES.md"].map((name) =>
  readFileSync(`${dirname(realpathSync(compiler))}/${name}`, "utf8"),
);
writeFileSync(new URL("NOTICES.md", out), licenses.join("\n"));
copyFileSync(new URL("NOTICES.md", out), new URL("packages/rs/NOTICES.md", root));
