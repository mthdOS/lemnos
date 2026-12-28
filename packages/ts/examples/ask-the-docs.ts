import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agent, capability, createSwarm, memoryStreams, ursulaStreams } from "../src/index.ts";

/**
 * A small swarm that answers a question from a folder of Markdown files. A
 * lead picks the files worth reading, one reader per file takes notes, and the
 * lead writes the answer to a file.
 *
 *   node examples/ask-the-docs.ts --docs ../../docs "When is an outcome unknown?"
 *
 * The model is Claude, through the `claude` command and the account it is
 * signed in to. Everything runs in this process unless `--url` names an Ursula
 * server. With one, start more copies with `--worker` to share the work, stop
 * any of them at any time, and run the same command again to carry on.
 */
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    docs: { type: "string", default: "docs" },
    out: { type: "string", default: "answers" },
    run: { type: "string", default: `ask-${Date.now()}` },
    url: { type: "string" },
    worker: { type: "boolean", default: false },
  },
});

function askModel(prompt: string, signal: AbortSignal): Promise<string> {
  const flags = ["-p", "--model", "haiku", "--tools", "", "--strict-mcp-config"];
  return new Promise((done, fail) => {
    const child = execFile("claude", flags, { signal, cwd: tmpdir() }, (error, stdout) =>
      error ? fail(error) : done(stdout.trim()),
    );
    child.stdin!.end(prompt);
  });
}

// Any Standard Schema library works here. This one trusts its input.
const input = <T>() => ({
  "~standard": {
    version: 1 as const,
    vendor: "example",
    validate: (value: unknown) => ({ value: value as T }),
    types: undefined as unknown as { input: T; output: T },
  },
});

const saveAnswer = capability({
  name: "answers.save",
  input: input<{ name: string; text: string }>(),
  authorize: ({ principalId, input: { name } }) =>
    principalId === "user_1" && /^[\w-]+$/.test(name),
  execute: async ({ name, text }) => {
    const path = join(resolve(options.out), `${name}.md`);
    await mkdir(resolve(options.out), { recursive: true });
    await writeFile(path, text);
    return path;
  },
  // Writing the same text to the same file again changes nothing.
  recover: "repeat",
});

const reader = agent({
  name: "reader",
  input: input<{ file: string; question: string }>(),
  run: ({ file, question }, task) =>
    task.step("take notes", async () => {
      console.log(`reading ${file}`);
      const text = await readFile(file, "utf8");
      return await askModel(
        `Quote or restate only what this file says that helps answer the question. Three sentences at most. Say "nothing" if it does not help.\n\nQuestion: ${question}\n\nFile:\n${text}`,
        task.signal,
      );
    }),
});

const lead = agent({
  name: "lead",
  input: input<{ docs: string; question: string }>(),
  run: async ({ docs, question }, task) => {
    const files = await task.step("choose files", async () => {
      const all = (await readdir(docs)).filter((name) => name.endsWith(".md"));
      const answer = await askModel(
        `Which of these files could help answer the question? Reply with file names only, one per line.\n\nQuestion: ${question}\n\nFiles:\n${all.join("\n")}`,
        task.signal,
      );
      const chosen = all.filter((name) => answer.includes(name));
      if (chosen.length === 0) throw new Error(`The model chose no file: ${answer}`);
      return chosen;
    });
    const notes = await task.delegate(
      reader,
      files.map((name) => ({ file: join(docs, name), question })),
    );
    const found = notes.map((note, i) =>
      note.status === "succeeded" ? `${files[i]}: ${note.result}` : `${files[i]}: not read`,
    );
    const text = await task.step("write answer", () =>
      askModel(
        `Answer the question from these notes in one short paragraph. Name the files you used.\n\nQuestion: ${question}\n\nNotes:\n${found.join("\n\n")}`,
        task.signal,
      ),
    );
    const saved = await task.act(saveAnswer, { name: task.runId, text });
    if (saved.status !== "succeeded") throw saved.error;
    return { text, path: saved.result };
  },
});

const streams =
  options.url === undefined
    ? memoryStreams()
    : ursulaStreams({ url: options.url, bucket: "ask-the-docs" });
const swarm = createSwarm({ streams, agents: [lead, reader] });
const worker = swarm.work({ concurrency: 4, stepTimeoutMs: 120_000 });

if (!options.worker) {
  const [question] = positionals;
  if (question === undefined) throw new Error("Pass a question.");
  const run = await swarm.start(lead, {
    runId: options.run,
    input: { docs: resolve(options.docs), question },
    principalId: "user_1",
    budget: 40,
  });
  const outcome = await run.outcome();
  await worker.stop();
  if (outcome.status === "failed") throw outcome.error;
  console.log(
    `\n${outcome.result.text}\n\nSaved to ${outcome.result.path}. Cost ${outcome.spent}.`,
  );
}
