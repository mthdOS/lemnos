import { agent, capability } from "../src/index.ts";

/** The agents that crash-test.ts runs, and the worker processes it kills. */

type Kind = "repeat" | "ask" | "neither";
export type SentAction = { key: string; kind: Kind; status: string; text: string };

const input = <T>() => ({
  "~standard": {
    version: 1 as const,
    vendor: "crash-test",
    validate: (value: unknown) => ({ value: value as T }),
    types: undefined as unknown as { input: T; output: T },
  },
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function crashAgents(serviceUrl: string) {
  const call = async (path: string, body: object, signal: AbortSignal) => {
    const response = await fetch(`${serviceUrl}${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
    });
    return (await response.json()) as { text?: string };
  };

  const action = (kind: Kind) =>
    capability({
      name: `send.${kind}`,
      input: input<{ text: string }>(),
      authorize: () => true,
      execute: async ({ text }, { idempotencyKey: key, signal }) =>
        (await call("/do", { key, text, kind }, signal)).text!,
      ...(kind === "repeat" ? { recover: "repeat" as const } : {}),
      ...(kind === "ask"
        ? {
            recover: async (_: { text: string }, { idempotencyKey: key, signal }) => {
              const { text } = await call("/ask", { key }, signal);
              return text === undefined ? undefined : { result: text };
            },
          }
        : {}),
    });
  const actions = { repeat: action("repeat"), ask: action("ask"), neither: action("neither") };
  const kinds = Object.keys(actions) as Kind[];

  const writer = agent({
    name: "writer",
    input: input<{ n: number }>(),
    run: async ({ n }, task) => {
      let text = `${n}`;
      const sent: SentAction[] = [];
      for (let i = 0; i < 3; i += 1) {
        const before = text;
        text = await task.step("think", async () => {
          await pause(50 + Math.random() * 150);
          // Never the same twice, like a model's answer.
          return `${before}>${Math.random().toString(36).slice(2, 7)}`;
        });
        const kind = kinds[(n + i) % 3]!;
        const { status, evidence } = await task.act(actions[kind], { text });
        sent.push({ key: evidence.idempotencyKey, kind, status, text });
      }
      return sent;
    },
  });

  const lead = agent({
    name: "lead",
    input: input<{ size: number }>(),
    run: async ({ size }, task) => {
      const drafts = await task.delegate(
        writer,
        Array.from({ length: size }, (_, n) => ({ n })),
      );
      return drafts.map((draft) =>
        draft.status === "succeeded" ? draft.result : draft.error.message,
      );
    },
  });
  return { lead, writer };
}
