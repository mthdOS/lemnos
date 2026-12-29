import { ParadeConfigurationError } from "../errors.ts";
import { Machine } from "../rules.ts";
import { validateInput } from "../schema.ts";
import { fingerprintInput } from "../store/fingerprint.ts";
import { writerOf, type Streams } from "../streams/streams.ts";
import { agentDefinition, type Agent, type TaskOutcome } from "./agent.ts";
import { decide, type SwarmApproveHandler, type SwarmDecision } from "./approval.ts";
import { loadOutcome } from "./attempt.ts";
import { changedLimits, limitsOf, placesFor, type Sizes } from "./limits.ts";
import { LIMITS_STREAM, RUNS_STREAM, runStream, stringify, type Child } from "./protocol.ts";
import { startWorker, type Worker, type WorkerOptions } from "./worker.ts";

/** The largest delay `setTimeout` honors; larger values fire immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export type SwarmOptions = {
  readonly streams: Streams;
  /** The agents this process knows. Its workers take only their tasks. */
  readonly agents: readonly Agent<unknown, unknown>[];
  /** Decides on every action that needs approval, now or later. Without it, they are rejected. */
  readonly approve?: SwarmApproveHandler;
  /**
   * Limits over all runs and workers. A number is how many tasks may do the
   * same thing at once, and an agent's `needs` says what its tasks take. For a
   * step's `needs`, `calls` is how many may run at once, and `perSecond` how
   * many may start in a second.
   *
   * Tasks take the limits in this order. What is used first counts for every
   * worker, until `setLimits()` changes it.
   */
  readonly limits?: Sizes;
};

export type RunRequest<Input> = {
  /**
   * Names the run and is part of every action's idempotency key. Starting the
   * same run twice starts it once.
   */
  readonly runId: string;
  readonly input: Input;
  /** On whose behalf the run acts. Every capability authorizes against it. */
  readonly principalId: string;
  /** The most the whole run may spend. A step costs 1 unless it says otherwise. */
  readonly budget: number;
};

export type RunOutcome<Result> = TaskOutcome<Result> & {
  readonly spent: number;
  /**
   * Idempotency keys of actions that may or may not have happened. Someone
   * has to check these, whatever the run's own status is.
   */
  readonly unknownActions: readonly string[];
};

export type Swarm = {
  /** Records the run. Any worker on the same streams can then pick it up. */
  start<Input, Result>(
    agent: Agent<Input, Result>,
    request: RunRequest<NoInfer<Input>>,
  ): Promise<{
    /**
     * Resolves when the run has ended. Rejects when `signal` aborts or the
     * streams cannot be read for a minute. The run goes on either way.
     */
    outcome(options?: { readonly signal?: AbortSignal }): Promise<RunOutcome<Result>>;
  }>;
  /**
   * Answers an approval that `approve` left pending. The first answer counts, and
   * the returned one is that. Asking again after an error is safe.
   */
  decide(decision: SwarmDecision): Promise<{ readonly approved: boolean }>;
  /**
   * Gives some of the limits new sizes, for all workers and while they run.
   * Whatever has a place keeps it, so a lower limit holds once enough of them
   * have finished. The other limits stay as they are.
   */
  setLimits(limits: Sizes): Promise<void>;
  /** Starts working on tasks in this process. */
  work(options?: WorkerOptions): Worker;
};

/**
 * Runs agents as many small tasks that any number of worker processes share.
 * All state lives in `streams`, so a worker can die at any point and another
 * one continues from the last saved step.
 */
export function createSwarm(options: SwarmOptions): Swarm {
  const { streams } = options;
  const limits = limitsOf(options.limits ?? {});
  const agents = new Map(
    options.agents.map((agent) => [agent.name, agentDefinition(agent)] as const),
  );
  if (agents.size !== options.agents.length) {
    throw new ParadeConfigurationError("createSwarm() agents must have different names.");
  }

  return {
    async start(agent, request) {
      const { runId, principalId, budget } = request;
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(runId)) {
        throw new ParadeConfigurationError("runId must be 1 to 100 letters, digits, - or _.");
      }
      if (typeof principalId !== "string" || principalId.trim().length === 0) {
        throw new ParadeConfigurationError("principalId must be a non-empty string.");
      }
      if (!(budget > 0 && Number.isFinite(budget))) {
        throw new ParadeConfigurationError("budget must be a number greater than 0.");
      }
      // Workers get the input as JSON, so that is the form to check and compare.
      const json = stringify({ agent: agent.name, input: request.input })!;
      const task = JSON.parse(json) as { agent: string; input: unknown };
      const definition = agentDefinition(agent);
      await validateInput(definition.input, task.input);
      const needs = await placesFor(definition, task.input, limits);
      const start: RunStart = {
        type: "start",
        op: crypto.randomUUID(),
        principalId,
        budget,
        task: needs.length === 0 ? task : { ...task, needs },
      };
      const description = describeStart(start);
      const stream = runStream(runId);
      const lines: unknown[] = [start];
      // Keeps workers away whose version would ignore what a task needs, or create tasks without.
      if (limits.length > 0) lines.unshift({ type: "uses-limits", op: crypto.randomUUID() });
      // Workers wait for a limit that they do not know.
      if (needs.length > 0) await streams.append(LIMITS_STREAM, [{ type: "declare", limits }]);
      const { events } = await writerOf(streams, stream)(lines);
      const first = (events as RunStart[]).find(({ type }) => type === "start");
      if (describeStart(first!) !== description) {
        throw new Error(`Run "${runId}" was already started with a different request.`);
      }
      await streams.append(RUNS_STREAM, [{ type: "started", run: runId }]);
      return { outcome: ({ signal } = {}) => waitForOutcome(streams, runId, signal) };
    },

    decide: (decision) => decide(streams, decision),

    async setLimits(sizes) {
      const changed = changedLimits(sizes, limits);
      if (changed.length === 0) return;
      // A limit that nobody has used yet could not be changed.
      const lines = [
        { type: "declare", limits },
        { type: "change", op: crypto.randomUUID(), limits: changed },
      ];
      await streams.append(LIMITS_STREAM, lines);
    },

    work({
      concurrency = 10,
      stepTimeoutMs = 600_000,
      silentAfterMs = 10_000,
      onError = console.error,
    } = {}) {
      if (!(Number.isInteger(concurrency) && concurrency > 0)) {
        throw new ParadeConfigurationError("concurrency must be a whole number greater than 0.");
      }
      for (const [name, value] of Object.entries({ stepTimeoutMs, silentAfterMs })) {
        if (!(value > 0 && value <= MAX_TIMEOUT_MS)) {
          throw new ParadeConfigurationError(
            `${name} must be a number greater than 0 and at most ${MAX_TIMEOUT_MS}.`,
          );
        }
      }
      return startWorker(streams, agents, limits, options.approve, {
        concurrency,
        stepTimeoutMs,
        silentAfterMs,
        onError,
      });
    },
  };
}

/** The first line of a run's stream. */
type RunStart = {
  readonly type: "start";
  readonly op: string;
  readonly principalId: string;
  readonly budget: number;
  readonly task: Child;
};

/** What packages/blood/swarm/run.blood says once a run has ended. */
type Ended<Result> = {
  readonly outcome: TaskOutcome<Result>;
  readonly spent: number;
  readonly unknownActions: readonly string[];
};

function describeStart(event: RunStart): string {
  const { principalId, budget, task } = event;
  return fingerprintInput(task.agent, { principalId, budget, input: task.input });
}

async function waitForOutcome<Result>(
  streams: Streams,
  runId: string,
  signal: AbortSignal | undefined,
): Promise<RunOutcome<Result>> {
  const rules = new Machine<readonly unknown[], Ended<Result> | null>("run");
  const done = new AbortController();
  const stop = signal === undefined ? done.signal : AbortSignal.any([signal, done.signal]);
  try {
    for await (const { events } of streams.follow(runStream(runId), stop)) {
      const ended = rules.step(events);
      if (ended === null) continue;
      const { outcome, spent, unknownActions } = ended;
      return { ...loadOutcome(outcome), spent, unknownActions };
    }
    throw signal?.reason;
  } finally {
    done.abort();
    rules.free();
  }
}
