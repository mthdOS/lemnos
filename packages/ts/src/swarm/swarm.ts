import { ParadeConfigurationError } from "../errors.ts";
import { Machine } from "../rules.ts";
import { validateInput } from "../schema.ts";
import { fingerprintInput } from "../store/fingerprint.ts";
import type { Streams } from "../streams/streams.ts";
import { agentDefinition, type Agent, type TaskOutcome } from "./agent.ts";
import { decide, type SwarmApproveHandler, type SwarmDecision } from "./approval.ts";
import { loadOutcome } from "./attempt.ts";
import { RUNS_STREAM, runStream, stringify } from "./protocol.ts";
import { startWorker, type Worker, type WorkerOptions } from "./worker.ts";

/** The largest delay `setTimeout` honors; larger values fire immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export type SwarmOptions = {
  readonly streams: Streams;
  /** The agents this process knows. Its workers take only their tasks. */
  readonly agents: readonly Agent<unknown, unknown>[];
  /** Decides on every action that needs approval, now or later. Without it, they are rejected. */
  readonly approve?: SwarmApproveHandler;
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
      const json = stringify({ agent: agent.name, input: request.input })!;
      const task = JSON.parse(json) as { agent: string; input: unknown };
      await validateInput(agentDefinition(agent).input, task.input);
      const start: RunStart = {
        type: "start",
        op: crypto.randomUUID(),
        principalId,
        budget,
        task,
      };
      const description = describeStart(start);
      const stream = runStream(runId);
      await streams.append(stream, [start]);
      const [first] = (await streams.read(stream)).events as RunStart[];
      if (describeStart(first!) !== description) {
        throw new Error(`Run "${runId}" was already started with a different request.`);
      }
      await streams.append(RUNS_STREAM, [{ type: "started", run: runId }]);
      return { outcome: ({ signal } = {}) => waitForOutcome(streams, runId, signal) };
    },

    decide: (decision) => decide(streams, decision),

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
      return startWorker(streams, agents, options.approve, {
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
  readonly task: { readonly agent: string; readonly input: unknown };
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
