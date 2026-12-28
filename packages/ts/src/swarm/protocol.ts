import type { StoredExecution } from "../store/store.ts";

/** The list of runs, which tells workers what to follow. */
export const RUNS_STREAM = "runs";
export const runStream = (run: string): string => `run-${run}`;

/** An error in the form that a stream can hold. */
export type SavedError = { readonly name: string; readonly message: string };

/** A value the rules pass on unread, or why it cannot be saved. */
export type Json = { readonly result?: unknown; readonly problem?: string };

export type Call =
  | { readonly type: "step"; readonly name: string; readonly cost: number }
  | {
      readonly type: "act";
      readonly name: string;
      readonly recovery: "none" | "repeat" | "ask";
      readonly input?: unknown;
      readonly problem?: string;
    }
  | {
      readonly type: "delegate";
      readonly agent: string;
      readonly children: readonly { readonly agent: string; readonly input?: unknown }[];
      readonly problem?: string;
    };

/** The events of packages/blood/swarm/attempt.blood. */
export type AttemptEvent =
  | { readonly type: "logged"; reason: string; lines: readonly unknown[]; offset: string }
  | { readonly type: "notLogged"; reason: string; error: SavedError }
  | { readonly type: "woke"; wake: string }
  | { readonly type: "called"; call: Call }
  | ({ readonly type: "returned" | "worked" } & Json)
  | { readonly type: "crashed"; error: SavedError; isFinal: boolean }
  | { readonly type: "timedOut"; ms: number }
  | { readonly type: "threw" | "refused"; error: SavedError }
  | { readonly type: "approving" | "executed" | "notFound" }
  | { readonly type: "claiming"; inputFingerprint: string }
  | { readonly type: "pending"; expiresAt: number }
  | { readonly type: "recording"; outcome: StoredExecution; problem?: string }
  | ({ readonly type: "found"; inputFingerprint: string } & Json);

/** What packages/blood/swarm/attempt.blood asks for. */
export type AttemptAsk =
  | { readonly do: "log"; reason: string; stream: string; offset?: string; line: unknown }
  | { readonly do: "sleep"; wake: string; ms: number }
  | {
      readonly do: "run";
      run: string;
      task: string;
      principalId: string;
      agent: string;
      input?: unknown;
    }
  | { readonly do: "execute" | "recover"; input?: unknown; idempotencyKey: string }
  | { readonly do: "claimed"; executionId: string }
  | { readonly do: "askPerson"; approvalId: string }
  | { readonly do: "decided"; approved: boolean }
  | { readonly do: "answer"; result?: unknown; error?: SavedError }
  | { readonly do: "storeFailed" | "abort" | "report"; error: SavedError }
  | { readonly do: "recorded" }
  | { readonly do: "work" | "rethrow" | "forget" };

/** The events of packages/blood/swarm/worker.blood. */
export type WorkerEvent =
  | { readonly type: "begin"; setup: object }
  | { readonly type: "listed"; lines: readonly unknown[] }
  | { readonly type: "followed"; run: string; lines: readonly unknown[] }
  | { readonly type: "wrote"; stream: string; error?: SavedError }
  | { readonly type: "tick"; now: number }
  | { readonly type: "stop" }
  | { readonly type: "seen"; worker: string; offset?: string; now: number }
  | { readonly type: "attempt"; claim: string; event: AttemptEvent };

/** What packages/blood/swarm/worker.blood asks for. */
export type WorkerAsk =
  | { readonly do: "append"; stream: string; line: unknown }
  | { readonly do: "write"; stream: string; lines: readonly unknown[] }
  | { readonly do: "follow"; run: string; stream: string }
  | { readonly do: "leave"; run: string }
  | { readonly do: "look"; worker: string; stream: string; offset?: string }
  | { readonly do: "attempt"; claim: string; ask: AttemptAsk }
  | { readonly do: "report"; error: SavedError }
  | { readonly do: "stopped" };

/**
 * Repairs text that was cut in the middle of an emoji. JavaScript allows it,
 * and Rust workers would refuse to read a stream that holds it.
 */
export const stringify = (value: unknown): string | undefined =>
  JSON.stringify(value, (_, part: unknown) =>
    typeof part === "string" ? part.toWellFormed() : part,
  );

/** The value as every later attempt will read it. */
export function toJson(value: unknown): Json {
  try {
    const text = stringify(value);
    return text === undefined ? {} : { result: JSON.parse(text) };
  } catch (error) {
    return { problem: saveError(error).message };
  }
}

export function saveError(error: unknown): SavedError {
  if (error instanceof Error) {
    return { name: error.name, message: error.message.toWellFormed() };
  }
  return { name: "Error", message: String(error).toWellFormed() };
}

export function loadError({ name, message }: SavedError): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}
