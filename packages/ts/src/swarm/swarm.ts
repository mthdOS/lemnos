import { ParadeConfigurationError } from "../errors.ts";
import { validateInput } from "../schema.ts";
import { fingerprintInput } from "../store/fingerprint.ts";
import type { Streams } from "../streams/streams.ts";
import { agentDefinition, type Agent, type TaskOutcome } from "./agent.ts";
import { RUNS_STREAM, runStream, type RunListEvent } from "./live-run.ts";
import { RunState, type RunEvent } from "./run.ts";
import { loadError } from "./task-log.ts";
import { startWorker, type Worker, type WorkerOptions } from "./worker.ts";

/** The largest delay `setTimeout` honors; larger values fire immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export type SwarmOptions = {
  readonly streams: Streams;
  /** The agents this process knows. Its workers take only their tasks. */
  readonly agents: readonly Agent<unknown, unknown>[];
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
      const json = JSON.stringify({ agent: agent.name, input: request.input });
      const task = JSON.parse(json) as { agent: string; input: unknown };
      await validateInput(agentDefinition(agent).input, task.input);
      const start: RunEvent = {
        type: "start",
        op: crypto.randomUUID(),
        principalId,
        budget,
        task,
      };
      const description = describeStart(start);
      const stream = runStream(runId);
      await streams.append(stream, [start]);
      const [first] = (await streams.read(stream)).events as (typeof start)[];
      if (describeStart(first!) !== description) {
        throw new Error(`Run "${runId}" was already started with a different request.`);
      }
      await streams.append(RUNS_STREAM, [{ type: "started", run: runId } satisfies RunListEvent]);
      return { outcome: ({ signal } = {}) => waitForOutcome(streams, runId, signal) };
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
      return startWorker(streams, agents, { concurrency, stepTimeoutMs, silentAfterMs, onError });
    },
  };
}

function describeStart(event: RunEvent): string {
  if (event.type !== "start") return "";
  const { principalId, budget, task } = event;
  return fingerprintInput(task.agent, { principalId, budget, input: task.input });
}

async function waitForOutcome<Result>(
  streams: Streams,
  runId: string,
  signal: AbortSignal | undefined,
): Promise<RunOutcome<Result>> {
  const state = new RunState();
  const done = new AbortController();
  const stop = signal === undefined ? done.signal : AbortSignal.any([signal, done.signal]);
  try {
    for await (const { events } of streams.follow(runStream(runId), stop)) {
      for (const event of events as RunEvent[]) state.apply(event);
      const { outcome, spent } = state;
      if (outcome === undefined) continue;
      const unknownActions = [...state.unknownActions];
      return outcome.status === "succeeded"
        ? { ...outcome, result: outcome.result as Result, spent, unknownActions }
        : { ...outcome, error: loadError(outcome.error), spent, unknownActions };
    }
    throw signal?.reason;
  } finally {
    done.abort();
  }
}
