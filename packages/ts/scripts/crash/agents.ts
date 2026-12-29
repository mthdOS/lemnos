import { agent, capability, tryLater } from "../../src/index.ts";

/** The agents that test.ts runs, and the worker processes it kills. */

type Kind = "repeat" | "ask" | "neither" | "approved";
export type SentAction = { key: string; kind: Kind; status: string; text: string };

const input = <T>() => ({
  "~standard": {
    version: 1 as const,
    vendor: "crash-test",
    validate: (value: unknown) => ({ value: value as T }),
    types: undefined as unknown as { input: T; output: T },
  },
});
/** Two tasks at a time may use a desk, and all of them share the model. */
export const LIMITS = { desk: 2, model: { calls: 30, perSecond: 300 } };
const DESKS = 100;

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
      approval: () => kind === "approved",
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
  const actions = {
    repeat: action("repeat"),
    ask: action("ask"),
    neither: action("neither"),
    approved: action("approved"),
  };
  const kinds = Object.keys(actions) as Kind[];

  const writer = agent({
    name: "writer",
    input: input<{ n: number }>(),
    needs: ({ n }) => [`desk:${n % DESKS}`],
    run: async ({ n }, task) => {
      const visit = { key: `${task.runId}/${task.id}`, desk: n % DESKS };
      // The other language reads what a step has saved, so both have to save the same.
      const go = (path: string) => call(path, visit, task.signal).then(() => null);
      await task.step("sit down", () => go("/sit"));
      let text = `${n}`;
      const sent: SentAction[] = [];
      for (let i = 0; i < 4; i += 1) {
        const before = text;
        const think = async () => {
          await pause(50 + Math.random() * 150);
          if (Math.random() < 0.15) throw tryLater(new Error("busy"), { afterMs: 100 });
          // Never the same twice, like a model's answer.
          return `${before}>${Math.random().toString(36).slice(2, 7)}`;
        };
        text = await task.step("think", think, { needs: ["model"] });
        const kind = kinds[(n + i) % 4]!;
        const { status, evidence } = await task.act(actions[kind], { text });
        sent.push({ key: evidence.idempotencyKey, kind, status, text });
      }
      await task.step("get up", () => go("/leave"));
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
  /** Leaves the decision to test.ts, which gives it later. */
  const approve = async ({ approvalId }: { approvalId: string }) => {
    await call("/approve", { key: approvalId }, new AbortController().signal);
    return { pending: true, expiresInMs: 20_000 } as const;
  };
  return { lead, writer, approve };
}
