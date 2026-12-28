import type { StandardSchemaV1 } from "../schema.ts";
import { joinAppends } from "../streams/joined.ts";
import type { Streams } from "../streams/streams.ts";
import type { AgentDefinition } from "./agent.ts";
import { Attempt } from "./attempt.ts";
import { LiveRun, RUNS_STREAM, type RunListEvent } from "./live-run.ts";
import type { TaskState } from "./run.ts";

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

type RunningTask = { readonly run: LiveRun; readonly task: TaskState; attempt?: Attempt };
/** What this worker has seen of another worker's stream. */
type Watched = { offset: string | undefined; quietMs: number; readAt: number };

const workerStream = (worker: string) => `worker-${worker}`;

/**
 * Claims ready tasks from every open run and works on them. Workers never talk
 * to each other: they claim through the run's stream, and show they are alive
 * by writing to a stream of their own.
 */
export function startWorker(
  streams: Streams,
  agents: ReadonlyMap<string, AgentDefinition<StandardSchemaV1, unknown>>,
  options: Required<WorkerOptions>,
): Worker {
  const { concurrency, stepTimeoutMs, silentAfterMs, onError } = options;
  const id = crypto.randomUUID();
  const append = joinAppends(streams);
  const runs = new Map<string, LiveRun>();
  const running = new Map<TaskState, RunningTask>();
  const watched = new Map<string, Watched>();
  const closed = new AbortController();
  let stopping = false;

  function onChange(run: LiveRun): void {
    for (const { run: owner, task, attempt } of running.values()) {
      if (owner === run && attempt !== undefined && task.claim?.worker !== id) attempt.stop();
    }
    if (run.state.outcome !== undefined && runs.delete(run.id)) {
      run.close();
      append(RUNS_STREAM, [{ type: "ended", run: run.id } satisfies RunListEvent]).catch(onError);
    }
    claimReadyTasks();
  }

  /**
   * After an outage, every worker looks silent for a moment. Without this, a
   * task would pass through many hands before the first of them could show a
   * sign of life, and would count each of them as lost.
   */
  function onClaim(worker: string): void {
    const seen = watched.get(worker);
    if (seen !== undefined) seen.quietMs = 0;
  }

  function claimReadyTasks(): void {
    if (stopping) return;
    const open = [...runs.values()];
    // Taking turns between runs keeps a large one from starving a small one.
    for (let i = open.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [open[i], open[j]] = [open[j]!, open[i]!];
    }
    for (let found = true; found && running.size < concurrency;) {
      found = false;
      for (const run of open) {
        if (running.size >= concurrency) return;
        const task = run.state.ready.pick(
          (ready) => agents.has(ready.agent) && !running.has(ready),
        );
        if (task === undefined) continue;
        found = true;
        void work(run, task);
      }
    }
  }

  async function work(run: LiveRun, task: TaskState, replaces?: string): Promise<void> {
    const entry: RunningTask = { run, task };
    running.set(task, entry);
    try {
      const op = crypto.randomUUID();
      const takeover = replaces === undefined ? {} : { replaces };
      const claimed = await run.write({
        type: "claim",
        op,
        task: task.id,
        worker: id,
        ...takeover,
      });
      // The next claim may already have arrived in the same batch of lines.
      if (!claimed || !run.state.holds(task.id, op)) return;
      entry.attempt = new Attempt({
        streams,
        run,
        task,
        claim: op,
        agent: agents.get(task.agent)!,
        stepTimeoutMs,
        isStopping: () => stopping,
      });
      await entry.attempt.run();
    } catch (error) {
      onError(error);
      // Trying again at once would fail in the same way, thousands of times a second.
      await delay(1_000);
    } finally {
      running.delete(task);
      claimReadyTasks();
    }
  }

  /**
   * A write can fail here and still reach the store, which leaves this worker
   * holding a task that it does not work on. Others would wait for it forever.
   */
  async function handBackForgottenTasks(): Promise<void> {
    for (const run of runs.values()) {
      for (const task of run.state.claimed) {
        if (task.claim?.worker !== id || running.has(task)) continue;
        const op = crypto.randomUUID();
        await run.write({ type: "hand-back", op, task: task.id, claim: task.claim.op });
      }
    }
  }

  /**
   * Does not wait for the answer. A request that hangs while the server
   * restarts would otherwise hold back the signs of life after it.
   */
  async function showSignOfLife(): Promise<void> {
    streams.append(workerStream(id), [{ type: "alive" }]).catch(onError);
  }

  /** Adds up how long each worker that holds a task has written nothing. */
  async function takeOverFromSilentWorkers(): Promise<void> {
    const held = [...runs.values()].flatMap((run) =>
      [...run.state.claimed].map((task) => ({ run, task, claim: task.claim! })),
    );
    const others = new Set(held.map(({ claim }) => claim.worker));
    others.delete(id);
    for (const worker of watched.keys()) if (!others.has(worker)) watched.delete(worker);
    await Promise.all(
      [...others].map(async (worker) => {
        const before = watched.get(worker);
        const { offset } = await streams.read(workerStream(worker), before?.offset);
        const readAt = performance.now();
        const unchanged = before !== undefined && before.offset === offset;
        // One long gap between two reads means that this worker was frozen or
        // the store was down, which says little about the other worker.
        const quiet = unchanged ? Math.min(readAt - before.readAt, silentAfterMs / 3) : 0;
        watched.set(worker, {
          offset,
          readAt,
          quietMs: unchanged ? before.quietMs + quiet : 0,
        });
      }),
    );
    for (const { run, task, claim } of held) {
      const isSilent = (watched.get(claim.worker)?.quietMs ?? 0) > silentAfterMs;
      if (!isSilent || !agents.has(task.agent) || running.has(task)) continue;
      if (stopping || running.size >= concurrency) return;
      if (run.state.holds(task.id, claim.op)) void work(run, task, claim.op);
    }
  }

  async function repeatedly(everyMs: number, action: () => Promise<void>): Promise<void> {
    while (!closed.signal.aborted) {
      await action().catch(onError);
      await delay(everyMs, closed.signal);
    }
  }

  async function followRunList(): Promise<void> {
    for await (const { events } of streams.follow(RUNS_STREAM, closed.signal)) {
      if (closed.signal.aborted) return;
      const list = events as RunListEvent[];
      const ended = new Set(list.filter(({ type }) => type === "ended").map(({ run }) => run));
      for (const { type, run } of list) {
        if (type !== "started" || ended.has(run) || runs.has(run)) continue;
        runs.set(run, new LiveRun({ streams, append, run, onChange, onClaim, onError }));
      }
    }
  }

  const loops = [
    repeatedly(silentAfterMs / 4, showSignOfLife),
    repeatedly(silentAfterMs / 4, takeOverFromSilentWorkers),
    repeatedly(1_000, handBackForgottenTasks),
    repeatedly(1_000, followRunList),
  ];

  return {
    async stop() {
      stopping = true;
      while (running.size > 0) await delay(20);
      closed.abort();
      for (const run of runs.values()) run.close();
      await Promise.all(loops);
    },
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done);
  });
}
