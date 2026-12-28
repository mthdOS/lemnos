import { globSync, readFileSync } from "node:fs";

/**
 * Checks that every error message in `content/errors.mdx` is still one that the packages write. A heading there is the
 * message itself, with `…` where the message has a value.
 */
const root = new URL("../", import.meta.url);
const page = readFileSync(new URL("content/errors.mdx", root), "utf8");
const source = globSync(["packages/ts/src/**/*.ts", "packages/blood/**/*.blood"], {
  cwd: new URL("../../", root),
})
  .map((file) => readFileSync(new URL(`../../${file}`, root), "utf8"))
  .join("\n")
  .replaceAll('\\"', '"');

const headings = [...page.matchAll(/^### `(.+)`$/gm)].map(([, message]) => message!);
const stale = headings.filter((message) => {
  const parts = message.split("…").map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return !new RegExp(parts.join(".{1,60}?")).test(source);
});
if (stale.length > 0) {
  console.error(`No package writes these messages any more:\n${stale.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`${headings.length} error messages match the source.`);
}
