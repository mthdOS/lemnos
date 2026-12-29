import type { Capability } from "../capability.ts";
import type { ExecutionResult } from "../execution/result.ts";
import { requireStandardSchema, type SchemaOutput, type StandardSchemaV1 } from "../schema.ts";

/** How one task ended. */
export type TaskOutcome<Result> =
  | { readonly status: "succeeded"; readonly result: Result }
  | { readonly status: "failed"; readonly error: Error };

/**
 * What an agent's `run` function works through. Every call is a step that is
 * saved when it finishes. If a worker dies, another one calls `run` again, and
 * the steps that were already saved return their saved result at once.
 *
 * `run` must therefore make the same calls in the same order each time, and do
 * anything that can differ between attempts (a model call, the time, a random
 * number) inside `step`. Steps run one at a time. Results are saved as JSON.
 */
export type Task = {
  readonly id: string;
  readonly runId: string;
  readonly principalId: string;
  /** Aborts when this worker must stop working on the task. */
  readonly signal: AbortSignal;

  /**
   * Does some work and saves its result. The work can run more than once if a
   * worker dies halfway, so put side effects in `act`. `cost` is taken from the
   * run's budget before each attempt, and is 1 unless given.
   *
   * The work starts once it has a place at each of the swarm's `limits` that it
   * `needs`. Work that cannot be done yet can throw `tryLater()`.
   */
  step<Result>(
    name: string,
    work: () => Result | Promise<Result>,
    options?: { readonly cost?: number; readonly needs?: readonly string[] },
  ): Promise<Result>;

  /**
   * Runs a capability as the run's principal. Its idempotency key stays the
   * same across attempts, and its input is the one recorded first. A request
   * whose input is invalid resolves as `failed`. Costs 1.
   */
  act<Input, Result>(
    capability: Capability<Input, Result>,
    input: unknown,
  ): Promise<ExecutionResult<Result>>;

  /**
   * Gives each input to an agent as a task of its own and resolves when all of
   * them have settled, in the same order. This worker is free for other tasks
   * in the meantime. Costs 1 per input.
   */
  delegate<Input, Result>(
    agent: Agent<Input, Result>,
    inputs: readonly NoInfer<Input>[],
  ): Promise<TaskOutcome<Result>[]>;
};

export type AgentDefinition<Schema extends StandardSchemaV1, Result> = {
  readonly name: string;
  readonly input: Schema;
  readonly run: (input: SchemaOutput<Schema>, task: Task) => Result | Promise<Result>;
  /**
   * The places of the swarm's `limits` that a task must have before it starts.
   * Each is the name of a limit, or that name and a key, such as `file:src/a.ts`,
   * and then each key has places of its own. The task keeps them until it settles,
   * also while it waits. Called once, where the task is created.
   */
  readonly needs?: (input: SchemaOutput<Schema>) => readonly string[];
};

type SchemaInput<Schema extends StandardSchemaV1> = NonNullable<
  Schema["~standard"]["types"]
>["input"];

/** A declared agent. Only `name` is public, and it must be unique in a swarm. */
export type Agent<Input, Result> = {
  readonly name: string;
  /** Carries the types to `start` and `delegate`. Never present at runtime. */
  readonly "~types"?: { readonly input: Input; readonly result: Result };
};

/**
 * Defines a role that a swarm's workers can take on: the input it expects and
 * the code that does one task. An agent holds no state between tasks.
 */
export function agent<Schema extends StandardSchemaV1, Result>(
  definition: AgentDefinition<Schema, Result>,
): Agent<SchemaInput<Schema>, Result> {
  const { name, input, run, needs } = definition;
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("agent() requires a non-empty name.");
  }
  if (typeof run !== "function") {
    throw new Error("agent() requires a run function.");
  }
  if (needs !== undefined && typeof needs !== "function") {
    throw new Error("agent() needs must be a function.");
  }
  requireStandardSchema("agent()", input);
  return Object.freeze({ name, input, run, ...(needs && { needs }) });
}

/** Recovers the full declaration, which the public `Agent` type leaves out. */
export function agentDefinition(
  agent: Agent<unknown, unknown>,
): AgentDefinition<StandardSchemaV1, unknown> {
  return agent as unknown as AgentDefinition<StandardSchemaV1, unknown>;
}
