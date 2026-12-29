import { loadError, saveError } from "../errors.ts";
import { Machine } from "../rules.ts";
import type { StandardSchemaV1 } from "../schema.ts";
import type { Streams } from "../streams/streams.ts";
import type { AgentDefinition } from "./agent.ts";
import type { SwarmApproveHandler } from "./approval.ts";
import { Attempt } from "./attempt.ts";
import { RUNS_STREAM, type Limit, type WorkerAsk, type WorkerEvent } from "./protocol.ts";

export type WorkerOptions = {
  /** How many tasks this worker runs at the same time. 10 unless given. */
  readonly concurrency?: number;
  /** A step that takes longer is stopped and tried again. 10 minutes unless given. */
  readonly stepTimeoutMs?: number;
  /** How long a worker may be silent before others take its tasks. 10 s unless given. */
  readonly silentAfterMs?: number;
  /** Told about problems the worker keeps retrying. `console.error` unless given. */
  readonly onError?: (error: unknown) => void;
};

export type Worker = {
  /**
   * Takes no new tasks and hands the current ones back at their next step, so
   * other workers can carry on. Resolves when nothing is running any more.
   */
  stop(): Promise<void>;
};

/**
 * Works on tasks from every open run. The rules decide which tasks to claim
 * and what each attempt does next; this reads and writes streams for them.
 */
export function startWorker(
  streams: Streams,
  agents: ReadonlyMap<string, AgentDefinition<StandardSchemaV1, unknown>>,
  limits: readonly Limit[],
  approve: SwarmApproveHandler | undefined,
  options: Required<WorkerOptions>,
): Worker {
  const { concurrency, stepTimeoutMs, silentAfterMs, onError } = options;
  const rules = new Machine<WorkerEvent, WorkerAsk[]>("worker");
  const attempts = new Map<string, Attempt>();
  const following = new Map<string, AbortController>();
  const closed = new AbortController();
  const queue: { readonly ask: WorkerAsk; readonly cause: unknown }[] = [];
  let isPerforming = false;
  let onStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (onStopped = resolve));

  /** `cause` is the original of an error in `event`, which the rules never see. */
  function tell(event: WorkerEvent, cause?: unknown): void {
    for (const ask of rules.step(event)) queue.push({ ask, cause });
    // An agent can call back at once. What came before that has to happen first.
    if (isPerforming) return;
    isPerforming = true;
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        perform(next.ask, next.cause);
      }
    } finally {
      isPerforming = false;
    }
  }

  function perform(ask: WorkerAsk, cause: unknown): void {
    switch (ask.do) {
      case "append":
        streams.append(ask.stream, [ask.line]).catch(onError);
        return;
      case "write":
        void write(ask.stream, ask.lines);
        return;
      case "writeLimits": {
        const time = { type: "time", worker: setup.worker, at: performance.now() };
        void write(ask.stream, ask.isTimed ? [time, ...ask.lines] : ask.lines);
        return;
      }
      case "follow":
        void followRun(ask.run, ask.stream);
        return;
      case "followLimits":
        void follow(ask.stream, closed.signal, (lines) => tell({ type: "limited", lines }));
        return;
      case "leave":
        following.get(ask.run)?.abort();
        following.delete(ask.run);
        return;
      case "look":
        void look(ask.worker, ask.stream, ask.offset);
        return;
      case "attempt":
        attemptOf(ask.claim).perform(ask.ask, cause);
        return;
      case "report":
        onError(loadError(ask.error));
        return;
      case "stopped":
        onStopped();
    }
  }

  function attemptOf(claim: string): Attempt {
    let attempt = attempts.get(claim);
    if (attempt === undefined) {
      attempt = new Attempt({
        streams,
        agents,
        limits,
        approve,
        stepTimeoutMs,
        onError,
        tell: (event, cause) => tell({ type: "attempt", claim, event }, cause),
        onForgotten: () => attempts.delete(claim),
      });
      attempts.set(claim, attempt);
    }
    return attempt;
  }

  async function write(stream: string, lines: readonly unknown[]): Promise<void> {
    try {
      await streams.append(stream, lines);
    } catch (error) {
      tell({ type: "wrote", stream, error: saveError(error) }, error);
      return;
    }
    tell({ type: "wrote", stream });
  }

  async function follow(
    stream: string,
    left: AbortSignal,
    onLines: (lines: readonly unknown[]) => void,
  ): Promise<void> {
    while (!left.aborted) {
      try {
        // Starting over after an error is safe: lines already applied are ignored.
        for await (const { events } of streams.follow(stream, left)) {
          if (left.aborted) return;
          onLines(events);
        }
      } catch (error) {
        onError(error);
        await delay(1_000, left);
      }
    }
  }

  function followRun(run: string, stream: string): Promise<void> {
    const left = new AbortController();
    following.set(run, left);
    return follow(stream, left.signal, (lines) => tell({ type: "followed", run, lines }));
  }

  async function look(worker: string, stream: string, from: string | undefined): Promise<void> {
    let offset: string | undefined;
    try {
      ({ offset } = await streams.read(stream, from));
    } catch (error) {
      onError(error);
    }
    const seen = { type: "seen", worker, now: performance.now() } as const;
    tell(offset === undefined ? seen : { ...seen, offset });
  }

  const setup = {
    worker: crypto.randomUUID(),
    agents: [...agents.keys()],
    limits,
    concurrency,
    silentAfterMs,
    seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
  };
  tell({ type: "begin", setup });
  const tick = () => tell({ type: "tick", now: Date.now() });
  tick();
  const ticking = setInterval(tick, silentAfterMs / 4);
  const listening = follow(RUNS_STREAM, closed.signal, (lines) => tell({ type: "listed", lines }));

  return {
    async stop() {
      tell({ type: "stop" });
      await stopped;
      clearInterval(ticking);
      closed.abort();
      for (const left of following.values()) left.abort();
      await listening;
    },
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}
