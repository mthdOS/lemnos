import type { ExecutionResult } from "../execution/result.ts";
import type { Streams } from "../streams/streams.ts";
import type { SavedError } from "./run.ts";

/** The first line of an attempt. Claims are numbered, so an old one is known. */
type AttemptStart = { readonly type: "attempt" };

export type SavedStep = {
  readonly type: "step";
  readonly index: number;
  readonly name: string;
  readonly result?: unknown;
  /** Set instead of `result` when the agent caught this step's error. */
  readonly error?: SavedError;
};

/** Written before an action runs, so a later attempt knows it may have happened. */
type ActionStart = {
  readonly type: "action-start";
  readonly index: number;
  readonly executionId: string;
  readonly capability: string;
  readonly input: unknown;
};

type ActionOutcome = {
  readonly type: "action-outcome";
  readonly index: number;
  readonly outcome: SavedOutcome;
};

type TaskLine = AttemptStart | SavedStep | ActionStart | ActionOutcome;
type TaskEvent = TaskLine & { readonly attempt: number };

/** An `ExecutionResult` whose error, if any, is a `SavedError`. */
export type SavedOutcome = ExecutionResult<unknown>;

export type ActionState = {
  readonly start: ActionStart;
  outcome: SavedOutcome | undefined;
};

/** The line did not count, because a later attempt had already begun. */
export class SupersededError extends Error {}

type TaskLogOptions = {
  readonly streams: Streams;
  readonly run: string;
  readonly task: string;
  /** The number of the claim that this attempt works under. */
  readonly attempt: number;
  /** Hears about every line that could not be written or did not count. */
  readonly onFailure: (error: unknown) => void;
};

/**
 * One task's own stream: the steps it finished and the actions it started.
 *
 * A frozen worker can wake up and write here long after losing the task. Every
 * attempt therefore begins with a line of its own, and from then on nothing
 * that an earlier attempt writes counts, except the news that an action
 * succeeded. So there is never more than one history, and once an attempt has
 * begun, it knows every action that can have started before it.
 */
export class TaskLog {
  readonly steps: SavedStep[] = [];
  readonly #actions = new Map<number, ActionState>();
  readonly #options: TaskLogOptions;
  readonly #stream: string;
  #latestAttempt = 0;
  #offset: string | undefined;

  constructor(options: TaskLogOptions) {
    this.#options = options;
    this.#stream = `task-${options.run}-${options.task}`;
  }

  action(index: number): ActionState | undefined {
    return this.#actions.get(index);
  }

  /** Steps whose action may have happened without anyone knowing. */
  unknownActions(): number[] {
    return [...this.#actions]
      .filter(([, action]) => !isKnown(action.outcome))
      .map(([index]) => index);
  }

  /** Takes the log over from earlier attempts and loads what they saved. */
  async begin(): Promise<void> {
    await this.append({ type: "attempt" });
  }

  /** Writes a line, then loads everything up to and including it. */
  async append(line: TaskLine): Promise<void> {
    const { streams, attempt, onFailure } = this.#options;
    try {
      await streams.append(this.#stream, [{ ...line, attempt }]);
      const { events, offset } = await streams.read(this.#stream, this.#offset);
      this.#offset = offset;
      for (const event of events as TaskEvent[]) this.#apply(event);
      if (this.#latestAttempt !== attempt) {
        throw new SupersededError("A later attempt has taken over this task.");
      }
    } catch (error) {
      onFailure(error);
      throw error;
    }
  }

  #apply(event: TaskEvent): void {
    if (event.type === "attempt") {
      this.#latestAttempt = Math.max(this.#latestAttempt, event.attempt);
      return;
    }
    const isCurrent = event.attempt === this.#latestAttempt;
    if (event.type === "step") {
      // The index also rules out a line that was written twice.
      if (isCurrent && event.index === this.steps.length) this.steps.push(event);
      return;
    }
    const action = this.#actions.get(event.index);
    if (event.type === "action-start") {
      if (isCurrent && action === undefined) {
        this.#actions.set(event.index, { start: event, outcome: undefined });
      }
      return;
    }
    // An earlier attempt knows only its own try. That it succeeded is certain.
    // That it was refused or failed says nothing about the tries after it.
    const isReliable = isCurrent || event.outcome.status === "succeeded";
    if (action !== undefined && isReliable && !isKnown(action.outcome)) {
      action.outcome = event.outcome;
    }
  }
}

function isKnown(outcome: SavedOutcome | undefined): boolean {
  return outcome !== undefined && outcome.status !== "unknown";
}

/** Why a value cannot be saved as JSON, or undefined when it can. */
export function jsonProblem(value: unknown): string | undefined {
  try {
    JSON.stringify(value);
    return undefined;
  } catch (error) {
    return saveError(error).message;
  }
}

export function saveError(error: unknown): SavedError {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "Error", message: String(error) };
}

export function loadError({ name, message }: SavedError): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}
