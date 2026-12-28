import { globSync, readFileSync } from "node:fs";

/**
 * Checks that every error in `content/errors.mdx` quotes a message that the packages still write. Each heading has one
 * or more messages under it, on lines of their own, with `…` where they have a value.
 */
const root = new URL("../", import.meta.url);
const page = readFileSync(new URL("content/errors.mdx", root), "utf8");
const source = globSync(["packages/ts/src/**/*.ts", "packages/blood/**/*.blood"], {
  cwd: new URL("../../", root),
})
  .map((file) => readFileSync(new URL(`../../${file}`, root), "utf8"))
  .join("\n")
  .replaceAll('\\"', '"');

const errors = page.split(/^### /m).slice(1);
const messages = errors.flatMap((error) => {
  const quoted = [...error.matchAll(/^`(.+)`$/gm)].map(([, message]) => message!);
  return quoted.length > 0 ? quoted : [""];
});
const stale = messages.filter((message) => {
  const parts = message.split("…").map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return message === "" || !new RegExp(parts.join(".{1,60}?")).test(source);
});
if (stale.length > 0) {
  const list = stale.map((message) => message || "(a heading without a message under it)");
  console.error(`No package writes these messages any more:\n${list.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`${messages.length} error messages match the source.`);
}
