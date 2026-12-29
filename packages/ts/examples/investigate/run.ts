import { readdirSync, readFileSync } from "node:fs";
import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// ---- The fixture: telemetry/ has the logs of a morning when orders began to fail. ----
const folder = new URL("telemetry/", import.meta.url);
const readLines = (file: string) => readFileSync(new URL(file, folder), "utf8").trim().split("\n");
/** The tracing service never answers. Only the worker's time limit ends this. */
const queryTraces = (signal: AbortSignal) =>
  new Promise<string[]>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason)),
  );

// ---- Your application's decisions. Replace these functions with calls to a model. ----
const Question = z.object({ source: z.string(), about: z.string() });
type Question = z.infer<typeof Question>;
type Finding = { evidence: string[]; next: Question[] };
let modelCalls = 0;

/** Keeps the lines that matter, and asks about whatever they mention. */
function interpret({ about }: Question, lines: string[]): Finding {
  modelCalls += 1;
  const evidence = lines.filter((line) => line.includes(about));
  const text = evidence.join("\n");
  const next: Question[] = [];
  const database = /no free connection to (\S+?)"/.exec(text)?.[1];
  if (database !== undefined) next.push({ source: "database", about: database });
  const release = /changed by (release \d+)/.exec(text)?.[1];
  if (release !== undefined) next.push({ source: "deploys", about: release });
  return { evidence, next };
}

// ---- Parade ----
/** Searches the log of one server. */
const reader = agent({
  name: "reader",
  input: z.object({ file: z.string(), about: z.string() }),
  run: ({ file, about }, task) =>
    task.step("search", () => readLines(file).filter((line) => line.includes(about))),
});

/** Answers one question. Logs are spread over servers, so it delegates again for those. */
const investigator = agent({
  name: "investigator",
  input: Question,
  run: async (question, task) => {
    const { source, about } = question;
    let lines: string[];
    if (source === "logs") {
      const files = await task.step("list servers", () =>
        readdirSync(folder)
          .filter((file) => file.startsWith("api-"))
          .sort(),
      );
      const parts = await task.delegate(
        reader,
        files.map((file) => ({ file, about })),
      );
      lines = parts.flatMap((part) => (part.status === "succeeded" ? part.result : []));
    } else {
      lines = await task.step(`query ${source}`, () =>
        source === "traces" ? queryTraces(task.signal) : readLines(`${source}.log`),
      );
    }
    return task.step("interpret", () => interpret(question, lines));
  },
});

/** Follows the evidence until nothing new comes up, and says what it could not find out. */
const lead = agent({
  name: "lead",
  input: z.object({ symptom: z.string() }),
  run: async ({ symptom }, task) => {
    const evidence: string[] = [];
    const missing: string[] = [];
    const asked: string[] = [];
    let open: Question[] = ["logs", "traces"].map((source) => ({ source, about: symptom }));
    while (open.length > 0) {
      asked.push(open.map(({ source }) => source).join(" + "));
      const answers = await task.delegate(investigator, open);
      const next: Question[] = [];
      for (const [i, answer] of answers.entries()) {
        if (answer.status === "failed") {
          missing.push(`${open[i]!.source}: ${answer.error.message}`);
          continue;
        }
        evidence.push(...answer.result.evidence);
        next.push(...answer.result.next);
      }
      open = next;
    }
    return { asked, evidence, missing };
  },
});

const streams = memoryStreams();
const startServer = () => {
  const swarm = createSwarm({ streams, agents: [lead, investigator, reader] });
  return { swarm, worker: swarm.work({ stepTimeoutMs: 300 }) };
};

const first = startServer();
const run = await first.swarm.start(lead, {
  runId: "incident-0412",
  principalId: "on_call",
  budget: 40,
  input: { symptom: " 500 " },
});
// Stop the first server once the logs have been read. The rest is not known yet.
while (modelCalls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
await first.worker.stop();
console.log(`server 1 stopped after ${modelCalls} model call`);

const second = startServer();
const outcome = await run.outcome();
await second.worker.stop();
if (outcome.status === "failed") throw outcome.error;
const { asked, evidence, missing } = outcome.result;
console.log(`asked:\n  ${asked.join("\n  ")}`);
console.log(`evidence:\n  ${evidence.sort().join("\n  ")}`);
console.log(`missing:\n  ${missing.join("\n  ")}`);
console.log(`model calls: ${modelCalls}, budget used: ${outcome.spent}`);
