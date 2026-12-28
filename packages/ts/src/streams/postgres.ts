import { query, type PostgresOptions } from "../postgres.ts";
import { Machine } from "../rules.ts";
import type { StreamBatch, Streams } from "./streams.ts";

type Goal = "append" | "write" | "read";
type Row = {
  readonly stream: string;
  readonly position: string;
  /** What one append wrote, as a JSON list. Only the rules' reads return it. */
  readonly events?: string;
};
type Answer =
  | { readonly type: "answered"; rows: readonly Row[]; now: number }
  | { readonly type: "failed"; code?: string; message: string; now: number };

/** The events and replies of one read or write in packages/blood/postgres/streams.blood. */
type Event =
  | { readonly type: "begin"; goal: Goal; stream: string; offset?: string; now: number }
  | Answer
  | { readonly type: "woke" };
type Ask =
  | {
      readonly do: "query";
      text: string;
      values: string[];
      hasEvents: boolean;
      limitMs: number;
    }
  | { readonly do: "sleep"; ms: number }
  | { readonly do: "keepSent" | "keep"; offset: string }
  | { readonly do: "fail"; message: string }
  | { readonly do: "done" | "giveUp" };

/** The ones for everyone who follows a stream. */
type Change =
  | { readonly type: "follow"; follower: number; stream: string; now: number }
  | { readonly type: "leave"; follower: number }
  | { readonly type: "written"; stream: string }
  | Answer
  | { readonly type: "woke" };
type Task =
  | { readonly do: "query"; text: string; values: string[]; limitMs: number }
  | { readonly do: "sleep"; ms: number }
  | { readonly do: "deliver"; follower: number; from: number; to: number; offset: string }
  | { readonly do: "fail"; follower: number; message: string }
  | { readonly do: "giveUp"; follower: number };

const now = () => performance.now();

/**
 * Streams in two Postgres tables, shared by every process that uses the
 * database. docs/api.md has the SQL that creates the tables.
 */
export function postgresStreams({ pool }: PostgresOptions): Streams {
  /** Exists while someone here follows a stream. */
  let news: News | undefined;

  async function exchange(
    goal: Goal,
    stream: string,
    offset?: string,
    body?: string,
  ): Promise<StreamBatch | undefined> {
    const rules = new Machine<Event, [Ask]>("stream");
    let rows: readonly Row[] = [];
    let problem: unknown;
    const place = { stream, ...(offset === undefined ? {} : { offset }) };
    let event: Event = { type: "begin", goal, ...place, now: now() };
    try {
      for (;;) {
        const [ask] = rules.step(event);
        switch (ask.do) {
          case "query":
            try {
              const values = ask.hasEvents ? [...ask.values, body!] : ask.values;
              rows = await query<Row>(pool, ask.text, values, ask.limitMs);
              event = answered(rows);
            } catch (error) {
              problem = error;
              event = failed(error);
            }
            break;
          case "sleep":
            await new Promise((resolve) => setTimeout(resolve, ask.ms));
            event = { type: "woke" };
            break;
          case "done":
            return undefined;
          case "keepSent":
            return { events: JSON.parse(body!) as unknown[], offset: ask.offset };
          case "keep":
            return { events: eventsIn(rows), offset: ask.offset };
          case "fail":
            throw new Error(ask.message, { cause: problem });
          case "giveUp":
            throw problem;
        }
      }
    } finally {
      rules.free();
    }
  }

  return {
    async append(stream, events) {
      if (events.length === 0) return;
      await exchange("append", stream, undefined, JSON.stringify(events));
      news?.written(stream);
    },

    read: async (stream, offset) => (await exchange("read", stream, offset))!,

    writer: (stream) => async (events, offset) => {
      const batch = await exchange("write", stream, offset, JSON.stringify(events));
      news?.written(stream);
      return batch!;
    },

    async *follow(stream, signal) {
      if (signal.aborted) return;
      const all = (news ??= new News(pool));
      const follower = all.follow(stream);
      signal.addEventListener("abort", follower.wake);
      try {
        for (;;) {
          await follower.arrived();
          if (signal.aborted) return;
          const { batches, problem } = follower;
          follower.batches = [];
          for (const { rows, offset } of batches) yield { events: eventsIn(rows), offset };
          if (problem !== undefined) throw problem.error;
        }
      } finally {
        signal.removeEventListener("abort", follower.wake);
        if (all.leave(follower) && news === all) news = undefined;
      }
    },
  };
}

/** Looks for what is new in all the streams that this process follows. */
class News {
  readonly #pool: PostgresOptions["pool"];
  readonly #rules = new Machine<Change, Task[]>("followers");
  readonly #followers = new Map<number, Follower>();
  #count = 0;
  #sleep: ReturnType<typeof setTimeout> | undefined;

  constructor(pool: PostgresOptions["pool"]) {
    this.#pool = pool;
  }

  follow(stream: string): Follower {
    const follower = new Follower((this.#count += 1));
    this.#followers.set(follower.id, follower);
    this.#tell({ type: "follow", follower: follower.id, stream, now: now() });
    return follower;
  }

  /** Returns whether nobody is left. Then this is over. */
  leave({ id }: Follower): boolean {
    this.#followers.delete(id);
    if (this.#followers.size > 0) {
      this.#tell({ type: "leave", follower: id });
      return false;
    }
    clearTimeout(this.#sleep);
    this.#rules.free();
    return true;
  }

  written(stream: string): void {
    this.#tell({ type: "written", stream });
  }

  #tell(change: Change, rows: readonly Row[] = [], problem?: unknown): void {
    for (const task of this.#rules.step(change)) {
      switch (task.do) {
        case "query":
          void this.#look(task);
          break;
        case "sleep":
          clearTimeout(this.#sleep);
          this.#sleep = setTimeout(() => this.#tell({ type: "woke" }), task.ms);
          break;
        case "deliver": {
          const follower = this.#followers.get(task.follower);
          const batch = { rows: rows.slice(task.from, task.to), offset: task.offset };
          follower?.batches.push(batch);
          follower?.wake();
          break;
        }
        case "fail":
          this.#fail(task.follower, new Error(task.message, { cause: problem }));
          break;
        case "giveUp":
          this.#fail(task.follower, problem);
      }
    }
  }

  async #look({ text, values, limitMs }: Extract<Task, { do: "query" }>): Promise<void> {
    let rows: readonly Row[] = [];
    let problem: unknown;
    let change: Change;
    try {
      rows = await query<Row>(this.#pool, text, values, limitMs);
      change = answered(rows);
    } catch (error) {
      problem = error;
      change = failed(error);
    }
    if (this.#followers.size > 0) this.#tell(change, rows, problem);
  }

  #fail(id: number, error: unknown): void {
    const follower = this.#followers.get(id);
    if (follower === undefined) return;
    follower.problem = { error };
    follower.wake();
  }
}

class Follower {
  readonly id: number;
  batches: { readonly rows: readonly Row[]; readonly offset: string }[] = [];
  problem: { readonly error: unknown } | undefined;
  #isAwake = false;
  #resolve = (): void => {};

  constructor(id: number) {
    this.id = id;
  }

  readonly wake = (): void => {
    this.#isAwake = true;
    this.#resolve();
  };

  /** Resolves when `wake` was called since the last time. */
  async arrived(): Promise<void> {
    if (!this.#isAwake) await new Promise<void>((resolve) => (this.#resolve = resolve));
    this.#isAwake = false;
  }
}

/** The events can be large, and the rules do not need them. */
const answered = (rows: readonly Row[]): Answer => ({
  type: "answered",
  rows: rows.map(({ stream, position }) => ({ stream, position })),
  now: now(),
});

function failed(error: unknown): Answer {
  const code = (error as { code?: unknown } | undefined)?.code;
  return {
    type: "failed",
    ...(typeof code === "string" ? { code } : {}),
    message: error instanceof Error ? error.message : String(error),
    now: now(),
  };
}

const eventsIn = (rows: readonly Row[]): unknown[] =>
  rows.flatMap(({ events }) => JSON.parse(events!) as unknown[]);
