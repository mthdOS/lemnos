import { loadError, saveError, type SavedError } from "../errors.ts";
import type { ExecutionEvidence } from "../execution/result.ts";
import type { ExecutionClaim, ExecutionStore, StoredExecution } from "./store.ts";

export type PostgresOptions = {
  /**
   * A connection pool, such as `Pool` from `pg`. Every call must be saved when
   * it resolves, so do not pass a client that is inside a transaction.
   */
  readonly pool: {
    query(text: string, values: (string | null)[]): Promise<{ readonly rows: readonly unknown[] }>;
  };
};

type Row = {
  readonly execution_id: string;
  readonly input_hash: string;
  readonly status: StoredExecution["status"] | null;
  /** The result, or the error, as JSON. Null when the action returned nothing. */
  readonly value: string | null;
  /** The process that runs the action has not said for 30 seconds that it is alive. */
  readonly is_silent: boolean;
};

const CLAIM = `
  insert into parade_executions
    (execution_id, capability, principal_id, idempotency_key, input_hash, alive_until)
  values ($1, $2, $3, $4, $5, now() + interval '30 seconds')
  on conflict (capability, principal_id, idempotency_key) do nothing
  returning execution_id`;

const FIND = `
  select execution_id, input_hash, status, value,
    status is null and alive_until < now() as is_silent
  from parade_executions
  where capability = $1 and principal_id = $2 and idempotency_key = $3`;

/** Saving the same outcome again is fine, because the reply to the first try can get lost. */
const RECORD = `
  update parade_executions set status = $2, value = $3::text
  where execution_id = $1
    and (status is null or (status = $2 and value is not distinct from $3::text))
  returning execution_id`;

/** The IDs travel as one JSON text, because drivers disagree on how to send a list. */
const STAY = `
  update parade_executions set alive_until = now() + interval '30 seconds'
  where status is null
    and execution_id in (select id::uuid from json_array_elements_text($1::text::json) as id)`;

const STAY_EVERY_MS = 10_000;

/** A dropped connection can leave a query without any answer. */
const QUERY_LIMIT_MS = 10_000;

/** How long to go on trying when the database fails and an outcome is at stake. */
const PATIENCE_MS = 30_000;

/**
 * A store in a Postgres table, shared by every process that uses the database.
 * docs/api.md has the SQL that creates the table.
 */
export function postgresStore({ pool }: PostgresOptions): ExecutionStore {
  /** The actions that this process is running. */
  const running = new Set<string>();
  /** One poll for each action that callers here wait for, however many they are. */
  const waits = new Map<string, Promise<StoredExecution>>();
  let timer: ReturnType<typeof setInterval> | undefined;

  function begin(executionId: string): void {
    running.add(executionId);
    if (timer !== undefined) return;
    timer = setInterval(() => {
      // If this keeps failing, others report `unknown` until the outcome is saved.
      query(STAY, [JSON.stringify([...running])]).catch(() => {});
    }, STAY_EVERY_MS);
    unref(timer);
  }

  function end(executionId: string): void {
    running.delete(executionId);
    if (running.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  }

  async function query(text: string, values: (string | null)[]): Promise<readonly unknown[]> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      const error = new Error(`Postgres did not answer within ${QUERY_LIMIT_MS / 1_000} seconds.`);
      limit = setTimeout(() => reject(error), QUERY_LIMIT_MS);
    });
    try {
      return (await Promise.race([pool.query(text, values), late])).rows;
    } finally {
      clearTimeout(limit);
    }
  }

  async function find(claim: ExecutionClaim): Promise<Row | undefined> {
    return (await query(FIND, names(claim)))[0] as Row | undefined;
  }

  async function settled(claim: ExecutionClaim, first: Row): Promise<StoredExecution> {
    const evidence: ExecutionEvidence = { executionId: first.execution_id, ...claim };
    let row: Row | undefined = first;
    let readAt = performance.now();
    for (let pause = 50; ; pause = Math.min(pause * 2, 1_000)) {
      if (row?.execution_id !== first.execution_id)
        return lost(evidence, "Its record was deleted.");
      if (row.status !== null) return load(evidence, row.status, row.value);
      if (row.is_silent) {
        return lost(evidence, "The process that runs it has not been heard from for 30 seconds.");
      }
      // Callers may have given up, so this must not keep the process alive.
      await new Promise((resolve) => unref(setTimeout(resolve, pause)));
      try {
        row = await find(claim);
        readAt = performance.now();
      } catch {
        if (performance.now() - readAt > PATIENCE_MS) {
          return lost(evidence, "The database cannot be read.");
        }
      }
    }
  }

  function wait(claim: ExecutionClaim, row: Row): Promise<StoredExecution> {
    let outcome = waits.get(row.execution_id);
    if (outcome === undefined) {
      outcome = settled(claim, row).finally(() => waits.delete(row.execution_id));
      // It fails on a value that someone broke by hand, when callers may have left.
      outcome.catch(() => {});
      waits.set(row.execution_id, outcome);
    }
    return outcome;
  }

  /** The action has run, so a short outage must not cost its outcome. */
  async function write(executionId: string, status: string, value: string | null): Promise<void> {
    const startedAt = performance.now();
    for (let pause = 50; ; pause = Math.min(pause * 2, 1_000)) {
      let rows: readonly unknown[];
      try {
        rows = await query(RECORD, [executionId, status, value]);
      } catch (error) {
        if (performance.now() - startedAt > PATIENCE_MS) throw error;
        await new Promise((resolve) => setTimeout(resolve, pause));
        continue;
      }
      if (rows.length > 0) return;
      throw new Error(`Execution "${executionId}" was never claimed, or is already recorded.`);
    }
  }

  return {
    async claim(claim) {
      if (!names(claim).every((name) => name.isWellFormed())) {
        // Postgres would replace the broken part, and make different names equal.
        throw new Error("Names and keys must be valid Unicode to be stored in Postgres.");
      }
      const hash = await sha256(claim.inputFingerprint);
      const executionId = crypto.randomUUID();
      for (;;) {
        const rows = await query(CLAIM, [executionId, ...names(claim), hash]);
        if (rows.length > 0) {
          begin(executionId);
          return { status: "claimed", executionId };
        }
        const row = await find(claim);
        // Deleted since the insert, so the key is free again.
        if (row === undefined) continue;
        if (row.input_hash !== hash) return { status: "conflict", executionId: row.execution_id };
        return { status: "existing", outcome: wait(claim, row) };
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

const names = ({ capability, principalId, idempotencyKey }: ExecutionClaim): string[] => [
  capability,
  principalId,
  idempotencyKey,
];

/** Lets the process end while the timer runs. Not every platform has `unref`. */
const unref = (timer: unknown): void => (timer as { unref?: () => void }).unref?.();

/** The fingerprint holds the input as plain text, which has no place in this table. */
async function sha256(text: string): Promise<string> {
  // UTF-8 would make different unpaired surrogates equal; JSON keeps them apart.
  const bytes = new TextEncoder().encode(JSON.stringify(text));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function save(execution: StoredExecution): string | null {
  const value = execution.status === "succeeded" ? execution.result : saveError(execution.error);
  // `undefined` for a function that returns nothing.
  return (JSON.stringify(value) as string | undefined) ?? null;
}

const NO_ERROR: SavedError = { name: "Error", message: "No error was saved." };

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

function lost(evidence: ExecutionEvidence, reason: string): StoredExecution {
  const error = new Error(
    `The outcome of this action was not saved. ${reason} The action may have happened, or may still happen if that process is only slow. Check before you try again with a new idempotencyKey.`,
  );
  return { status: "unknown", error, evidence };
}
