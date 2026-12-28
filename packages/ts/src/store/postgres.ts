import { loadError, saveError, type SavedError } from "../errors.ts";
import type { ExecutionEvidence } from "../execution/result.ts";
import { Machine } from "../rules.ts";
import type { ExecutionStore, StoredExecution } from "./store.ts";

export type PostgresOptions = {
  /**
   * A connection pool, such as `Pool` from `pg`. Every call must be saved when
   * it resolves, so do not pass a client that is inside a transaction.
   */
  readonly pool: {
    query(text: string, values: (string | null)[]): Promise<{ readonly rows: readonly unknown[] }>;
  };
};

/** The events and replies of packages/blood/postgres.blood. */
type Event =
  | { readonly type: "claim"; evidence: ExecutionEvidence }
  | { readonly type: "record"; executionId: string; status: string; now: number }
  | { readonly type: "stay"; running: string[] }
  | { readonly type: "answered"; rows: Row[]; now: number }
  | { readonly type: "failed"; now: number }
  | { readonly type: "woke" };
type Ask =
  | { readonly do: "query"; text: string; values: string[]; hasValue: boolean; limitMs: number }
  | { readonly do: "sleep"; ms: number }
  | { readonly do: "claimed"; executionId: string; stayEveryMs: number }
  | { readonly do: "existing"; executionId: string }
  | { readonly do: "conflict"; executionId: string }
  | { readonly do: "settled"; status: StoredExecution["status"] }
  | { readonly do: "lost"; message: string }
  | { readonly do: "fail"; message: string }
  | { readonly do: "done" | "giveUp" };
/** How a claim ends, unless the request came before. */
type Claimed = Extract<Ask, { do: "claimed" | "conflict" }>;
type Existing = Extract<Ask, { do: "existing" }>;
type Outcome =
  | Extract<Ask, { do: "lost" }>
  | (Extract<Ask, { do: "settled" }> & { readonly value: string | null });
/** Ends with an answer. One that waits for an earlier request says so first. */
type Exchange = AsyncGenerator<Existing, Claimed | Outcome | undefined>;

type Row = {
  readonly execution_id: string;
  readonly input_hash?: string;
  readonly status?: string | null;
  readonly is_silent?: boolean;
  /** The result, or the error, as JSON. Null when the action returned nothing. */
  readonly value?: string | null;
};

const now = () => performance.now();

/**
 * A store in a Postgres table, shared by every process that uses the database.
 * docs/api.md has the SQL that creates the table.
 */
export function postgresStore({ pool }: PostgresOptions): ExecutionStore {
  /** The actions that this process is running. */
  const running = new Set<string>();
  /** One wait for each action that callers here wait for, however many they are. */
  const waits = new Map<string, Promise<StoredExecution>>();
  let timer: ReturnType<typeof setInterval> | undefined;

  /** Does what the rules ask for until they are done. */
  async function* exchange(event: Event, value: string | null = null): Exchange {
    const rules = new Machine<Event, Ask[]>("postgres");
    // Callers may have stopped waiting for an outcome, but one must not get lost.
    const mayEnd = event.type !== "record";
    let row: Row | undefined;
    let problem: unknown;
    try {
      for (;;) {
        for (const ask of rules.step(event)) {
          switch (ask.do) {
            case "query":
              try {
                const values = ask.hasValue ? [...ask.values, value] : ask.values;
                const rows = (await query(ask.text, values, ask.limitMs)) as Row[];
                row = rows[0];
                // A result can be large, and the rules do not need it.
                event = {
                  type: "answered",
                  rows: rows.map((found) => ({ ...found, value: null })),
                  now: now(),
                };
              } catch (error) {
                problem = error;
                event = { type: "failed", now: now() };
              }
              break;
            case "sleep":
              await new Promise((resolve) => {
                const pause = setTimeout(resolve, ask.ms);
                if (mayEnd) unref(pause);
              });
              event = { type: "woke" };
              break;
            case "existing":
              yield ask;
              break;
            case "claimed":
            case "conflict":
            case "lost":
              return ask;
            case "settled":
              return { ...ask, value: row?.value ?? null };
            case "done":
              return undefined;
            case "fail":
              throw new Error(ask.message);
            case "giveUp":
              throw problem;
          }
        }
      }
    } finally {
      rules.free();
    }
  }

  async function query(
    text: string,
    values: (string | null)[],
    limitMs: number,
  ): Promise<readonly unknown[]> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      const error = new Error(`Postgres did not answer within ${limitMs / 1_000} seconds.`);
      limit = setTimeout(() => reject(error), limitMs);
    });
    try {
      return (await Promise.race([pool.query(text, values), late])).rows;
    } finally {
      clearTimeout(limit);
    }
  }

  function begin(executionId: string, stayEveryMs: number): void {
    running.add(executionId);
    if (timer !== undefined) return;
    timer = setInterval(() => {
      // If this keeps failing, others report `unknown` until the outcome is saved.
      exchange({ type: "stay", running: [...running] })
        .next()
        .catch(() => {});
    }, stayEveryMs);
    unref(timer);
  }

  function end(executionId: string): void {
    running.delete(executionId);
    if (running.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  }

  function wait(evidence: ExecutionEvidence, answers: Exchange): Promise<StoredExecution> {
    const { executionId } = evidence;
    let outcome = waits.get(executionId);
    if (outcome !== undefined) {
      void answers.return(undefined);
      return outcome;
    }
    outcome = settled(evidence, answers).finally(() => waits.delete(executionId));
    // It fails on a value that someone broke by hand, when callers may have left.
    outcome.catch(() => {});
    waits.set(executionId, outcome);
    return outcome;
  }

  async function write(executionId: string, status: string, value: string | null): Promise<void> {
    await exchange({ type: "record", executionId, status, now: now() }, value).next();
  }

  return {
    async claim(claim) {
      const names = [claim.capability, claim.principalId, claim.idempotencyKey];
      if (!names.every((name) => name.isWellFormed())) {
        // Postgres would replace the broken part, and make different names equal.
        throw new Error("Names and keys must be valid Unicode to be stored in Postgres.");
      }
      const evidence = { executionId: crypto.randomUUID(), ...claim };
      const answers = exchange({ type: "claim", evidence });
      const answer = (await answers.next()).value as Claimed | Existing;
      const { executionId } = answer;
      switch (answer.do) {
        case "claimed":
          begin(executionId, answer.stayEveryMs);
          return { status: "claimed", executionId };
        case "conflict":
          return { status: "conflict", executionId };
        case "existing":
          return { status: "existing", outcome: wait({ executionId, ...claim }, answers) };
      }
    },

    async record(execution) {
      const { executionId } = execution.evidence;
      try {
        let value: string | null;
        try {
          value = save(execution);
        } catch (cause) {
          const error = new Error("The action ran, but its result cannot be saved as JSON.", {
            cause,
          });
          await write(executionId, "unknown", JSON.stringify(saveError(error)));
          throw error;
        }
        await write(executionId, execution.status, value);
      } finally {
        end(executionId);
      }
    },
  };
}

/** Lets the process end while the timer runs. Not every platform has `unref`. */
const unref = (timer: unknown): void => (timer as { unref?: () => void }).unref?.();

function save(execution: StoredExecution): string | null {
  const value = execution.status === "succeeded" ? execution.result : saveError(execution.error);
  // `undefined` for a function that returns nothing.
  return (JSON.stringify(value) as string | undefined) ?? null;
}

const NO_ERROR: SavedError = { name: "Error", message: "No error was saved." };

async function settled(evidence: ExecutionEvidence, answers: Exchange): Promise<StoredExecution> {
  const answer = (await answers.next()).value as Outcome;
  if (answer.do === "lost") {
    return { status: "unknown", error: new Error(answer.message), evidence };
  }
  return load(evidence, answer.status, answer.value);
}

function load(
  evidence: ExecutionEvidence,
  status: StoredExecution["status"],
  value: string | null,
): StoredExecution {
  const saved: unknown = value === null ? undefined : JSON.parse(value);
  if (status === "succeeded") return { status, result: saved, evidence };
  // Someone who settles an action by hand may leave the error out.
  return { status, error: loadError((saved ?? NO_ERROR) as SavedError), evidence };
}
