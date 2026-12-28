import type { ExecutionEvidence } from "../execution/result.ts";
import { Machine } from "../rules.ts";
import type { ExecutionStore, StoredExecution } from "./store.ts";

/** The events and replies of packages/blood/claims.blood. */
type Event = { type: "claim" | "record"; evidence: ExecutionEvidence };
type Reply =
  | { status: "claimed" | "existing" | "conflict"; executionId: string }
  | { status: "settled" }
  | { status: "refused"; message: string };

type Pending = {
  readonly promise: Promise<StoredExecution>;
  readonly resolve: (execution: StoredExecution) => void;
};

/**
 * A store in this process's memory, for development and tests. It does not
 * survive a restart, and other processes cannot see it.
 */
export function memoryStore(): ExecutionStore {
  const claims = new Machine<Event, Reply>("claims");
  const outcomes = new Map<string, Pending>();

  return {
    async claim(claim) {
      const evidence = { ...claim, executionId: crypto.randomUUID() };
      const reply = claims.step({ type: "claim", evidence: named(evidence) });
      if (reply.status === "claimed") {
        outcomes.set(reply.executionId, pending());
        return { status: "claimed", executionId: reply.executionId };
      }
      if (reply.status === "existing") {
        return { status: "existing", outcome: outcomes.get(reply.executionId)!.promise };
      }
      if (reply.status === "conflict")
        return { status: "conflict", executionId: reply.executionId };
      throw new Error(`Parade's rules answered a claim with "${reply.status}".`);
    },

    async record(execution) {
      const reply = claims.step({ type: "record", evidence: named(execution.evidence) });
      if (reply.status === "refused") throw new Error(reply.message);
      outcomes.get(execution.evidence.executionId)!.resolve(execution);
    },
  };
}

/**
 * Text in the rules is UTF-8, which has no unpaired surrogates and would make
 * two such names equal. JSON writes them as escapes, so names stay apart.
 */
function named(evidence: ExecutionEvidence): ExecutionEvidence {
  return {
    ...evidence,
    principalId: JSON.stringify(evidence.principalId),
    idempotencyKey: JSON.stringify(evidence.idempotencyKey),
  };
}

function pending(): Pending {
  let resolve!: Pending["resolve"];
  const promise = new Promise<StoredExecution>((settle) => (resolve = settle));
  return { promise, resolve };
}
