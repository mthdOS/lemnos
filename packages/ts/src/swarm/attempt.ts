import { InvalidInputError, validateInput, type StandardSchemaV1 } from "../schema.ts";
import type { ExecutionResult } from "../execution/result.ts";
import { UnfingerprintableValueError } from "../store/fingerprint.ts";
import type { Streams } from "../streams/streams.ts";
import { act, loadOutcome } from "./act.ts";
import { agentDefinition, type Agent, type AgentDefinition, type Task } from "./agent.ts";
import type { LiveRun } from "./live-run.ts";
import { childId, FinalError, MAX_LOST_WORKERS, type SavedError, type TaskState } from "./run.ts";
import {
  jsonProblem,
  loadError,
  saveError,
  SupersededError,
  TaskLog,
  type SavedOutcome,
} from "./task-log.ts";

/** This worker no longer has the task, or has handed it back. */
class Stopped extends Error {}

type AttemptOptions = {
  readonly streams: Streams;
  readonly run: LiveRun;
  readonly task: TaskState;
  readonly claim: string;
  readonly agent: AgentDefinition<StandardSchemaV1, unknown>;
  readonly stepTimeoutMs: number;
  /** True once the worker wants to hand its tasks back between two steps. */
  readonly isStopping: () => boolean;
};

/**
 * One worker's attempt at one claimed task: runs the agent, saves its steps,
 * and reports how it ended. The agent's code can outlive the attempt, for
 * example when a time limit passes, so after the attempt has ended none of the
 * task's methods does anything or ever resolves.
 */
export class Attempt {
  readonly #options: AttemptOptions;
  readonly #log: TaskLog;
  readonly #aborter = new AbortController();
  readonly #ended: Promise<never>;
  #rejectEnded!: (reason: unknown) => void;
  #limit: ReturnType<typeof setTimeout> | undefined;
  #next = 0;
  #inStep = false;
  /** An error the agent received from a step and may have caught. */
  #thrown: { readonly name: string; readonly error: unknown } | undefined;

  constructor(options: AttemptOptions) {
    this.#options = options;
    this.#log = new TaskLog({
      streams: options.streams,
      run: options.run.id,
      task: options.task.id,
      attempt: options.task.attempts,
      onFailure: (error) =>
        this.#end(error instanceof SupersededError ? new Stopped(error.message) : error),
    });
    this.#ended = new Promise((_, reject) => (this.#rejectEnded = reject));
    this.#ended.catch(() => {});
  }

  /** Ends the attempt because another worker has taken the task over. */
  stop(): void {
    this.#end(new Stopped("The task has moved to another worker."));
  }

  async run(): Promise<void> {
    const { run, task, claim } = this.#options;
    const ids = () => ({ op: crypto.randomUUID(), task: task.id, claim });
    try {
      await this.#log.begin();
    } catch (error) {
      if (error instanceof SupersededError) return;
      // Without the log, nobody can say which actions are unknown. The worker
      // hands the task back instead of reporting a failure.
      throw error;
    }
    try {
      if (task.lostWorkers >= MAX_LOST_WORKERS) throw lostWorkers(task);
      this.#startLimit();
      const result = await Promise.race([this.#ended, this.#runAgent()]);
      this.#stopLimit();
      const unknownActions = this.#unknownActions();
      await run.write({ type: "finish", ...ids(), result, unknownActions });
    } catch (error) {
      if (error instanceof Stopped) return;
      this.#end(error);
      const final = error instanceof FinalError;
      if (!final) {
        // Whatever failed may need a moment, for example a model's rate limit.
        await delay(Math.min(30_000, 500 * 4 ** task.failures) * (0.5 + Math.random()));
      }
      const unknownActions = this.#unknownActions();
      await run.write({ type: "fail", ...ids(), error: saveError(error), final, unknownActions });
    } finally {
      this.#end(new Stopped("The attempt has ended."));
    }
  }

  async #runAgent(): Promise<unknown> {
    const { agent } = this.#options;
    const result = await agent.run(await this.#validInput(), this.#task());
    if (this.#inStep) {
      throw new FinalError("The agent returned before its last step finished. Await each step.");
    }
    const problem = jsonProblem(result);
    if (problem !== undefined) {
      throw new FinalError(`The agent's result is not JSON: ${problem}`);
    }
    return result;
  }

  async #validInput(): Promise<unknown> {
    const { agent, task } = this.#options;
    try {
      return await validateInput(agent.input, task.input);
    } catch (error) {
      throw new FinalError(`Invalid input for agent "${agent.name}": ${saveError(error).message}`);
    }
  }

  #task(): Task {
    const { run, task } = this.#options;
    return {
      id: task.id,
      runId: run.id,
      principalId: run.state.started!.principalId,
      signal: this.#aborter.signal,

      step: (name, work, { cost = 1 } = {}) => {
        if (!(cost >= 0 && Number.isFinite(cost))) {
          return mayFloat(
            Promise.reject(new Error("task.step() cost must be a number of at least 0.")),
          );
        }
        const step = this.#step(name, async (index) => {
          await this.#spend(index, cost);
          return await this.#limited(work);
        });
        return mayFloat(step) as Promise<never>;
      },

      act: (capability, input) => {
        const step = this.#step(capability.name, async (index) => {
          await this.#spend(index, 1);
          return await this.#limited(() => this.#act(index, capability, input));
        });
        return mayFloat(step.then((saved) => loadOutcome(saved as SavedOutcome)));
      },

      delegate: (agent, inputs) => {
        const step = this.#step(`delegate to ${agent.name}`, (index) =>
          this.#delegate(index, agent, inputs),
        );
        return mayFloat(
          step.then((settled) =>
            (settled as { status: string; error: SavedError }[]).map((child) =>
              child.status === "failed" ? { ...child, error: loadError(child.error) } : child,
            ),
          ),
        ) as Promise<never>;
      },
    };
  }

  /** Returns the step's saved result, or does it and saves the result. */
  async #step(name: string, work: (index: number) => Promise<unknown>): Promise<unknown> {
    if (this.#aborter.signal.aborted) return await new Promise<never>(() => {});
    if (this.#inStep) {
      this.#end(
        new FinalError(`Step "${name}" began before the one before it finished. Await each step.`),
      );
      return await new Promise<never>(() => {});
    }
    this.#inStep = true;
    this.#stopLimit();
    try {
      await this.#saveCaughtError();
      const index = this.#next;
      if (index === this.#log.steps.length) {
        if (this.#options.isStopping()) await this.#handBack();
        let result: unknown;
        try {
          result = await work(index);
        } catch (error) {
          this.#thrown = { name, error };
          throw error;
        }
        const problem = jsonProblem(result);
        if (problem !== undefined) {
          throw new FinalError(`The result of step "${name}" is not JSON: ${problem}`);
        }
        await this.#log.append({ type: "step", index, name, result });
      }
      const step = this.#log.steps[index]!;
      if (step.name !== name) {
        throw new FinalError(
          `Step ${index} was saved as "${step.name}", but the agent now calls "${name}". Do work that can change between attempts inside task.step().`,
        );
      }
      this.#next += 1;
      if (step.error !== undefined) throw loadError(step.error);
      return step.result;
    } catch (error) {
      // A mistake in the agent's code must not look like a failed step to it.
      if (error instanceof FinalError) this.#end(error);
      if (this.#aborter.signal.aborted) return await new Promise<never>(() => {});
      throw error;
    } finally {
      this.#inStep = false;
      if (!this.#aborter.signal.aborted) this.#startLimit();
    }
  }

  /**
   * A step that throws is not saved, so the next attempt tries it again. Only
   * when the agent carries on instead is the error part of its history.
   */
  async #saveCaughtError(): Promise<void> {
    const thrown = this.#thrown;
    if (thrown === undefined) return;
    this.#thrown = undefined;
    const { name, error } = thrown;
    await this.#log.append({ type: "step", index: this.#next, name, error: saveError(error) });
    this.#next += 1;
  }

  async #spend(step: number, amount: number): Promise<void> {
    const { run, task, claim } = this.#options;
    const op = crypto.randomUUID();
    const event = { type: "spend", op, task: task.id, claim, step, amount } as const;
    if (!(await this.#stored(() => run.write(event)))) await this.#refused(amount);
  }

  async #act(
    index: number,
    capability: Parameters<Task["act"]>[0],
    input: unknown,
  ): Promise<ExecutionResult<unknown>> {
    const { run, task } = this.#options;
    const { principalId } = run.state.started!;
    const idempotencyKey = `${run.id}/${task.id}/${index}`;
    const refuse = (error: unknown): ExecutionResult<unknown> => {
      const evidence = {
        executionId: "",
        capability: capability.name,
        principalId,
        idempotencyKey,
        inputFingerprint: "",
      };
      return { status: "failed", error: saveError(error), evidence };
    };
    const problem = jsonProblem(input);
    if (problem !== undefined) return refuse(new Error(`The input is not JSON: ${problem}`));
    try {
      const { signal } = this.#aborter;
      await act({
        log: this.#log,
        index,
        capability,
        // A repeat gets the recorded JSON, so the first try must see the same.
        input: input === undefined ? undefined : JSON.parse(JSON.stringify(input)),
        principalId,
        idempotencyKey,
        signal,
      });
      // The saved form, so this attempt sees exactly what a later one would.
      return this.#log.action(index)!.outcome!;
    } catch (error) {
      const refused =
        error instanceof InvalidInputError || error instanceof UnfingerprintableValueError;
      if (!refused || this.#log.action(index) !== undefined) throw error;
      return refuse(error);
    }
  }

  async #delegate(
    step: number,
    agent: Agent<unknown, unknown>,
    inputs: readonly unknown[],
  ): Promise<unknown> {
    if (inputs.length === 0) return [];
    const { run, task, claim } = this.#options;
    if (run.state.tasks.has(childId(task.id, step, 0))) {
      // An earlier attempt created these tasks, and this one could only claim
      // the task again because all of them have settled.
      const outcomes: unknown[] = [];
      for (let index = 0; ; index += 1) {
        const child = run.state.tasks.get(childId(task.id, step, index));
        if (child === undefined) return outcomes;
        outcomes.push(child.outcome);
      }
    }
    const problem = jsonProblem(inputs);
    if (problem !== undefined) {
      throw new FinalError(`An input for agent "${agent.name}" is not JSON: ${problem}`);
    }
    const children = inputs.map((input) => ({ agent: agentDefinition(agent).name, input }));
    const op = crypto.randomUUID();
    const event = { type: "delegate", op, task: task.id, claim, step, children } as const;
    if (!(await this.#stored(() => run.write(event)))) await this.#refused(children.length);
    return await this.#leave("The task waits for the tasks it delegated.");
  }

  async #handBack(): Promise<never> {
    const { run, task, claim } = this.#options;
    const op = crypto.randomUUID();
    await this.#stored(() => run.write({ type: "hand-back", op, task: task.id, claim }));
    return await this.#leave("The worker is shutting down.");
  }

  /** A line did not count: either the budget is spent or the task has moved. */
  async #refused(amount: number): Promise<never> {
    const { run, task, claim } = this.#options;
    if (!run.state.holds(task.id, claim)) {
      return await this.#leave("The task has moved to another worker.");
    }
    const { spent, started } = run.state;
    this.#end(
      new FinalError(
        `The run's budget is spent: ${spent} of ${started!.budget} used, and this step needs ${amount}.`,
      ),
    );
    return await new Promise<never>(() => {});
  }

  /** Stops here without failing. The agent's code never learns about it. */
  async #leave(why: string): Promise<never> {
    this.#end(new Stopped(why));
    return await new Promise<never>(() => {});
  }

  /** The agent cannot do anything about a store that fails, so it never sees it. */
  async #stored<Result>(write: () => Promise<Result>): Promise<Result> {
    try {
      return await write();
    } catch (error) {
      this.#end(error);
      return await new Promise<never>(() => {});
    }
  }

  async #limited<Result>(work: () => Result | Promise<Result>): Promise<Result> {
    this.#startLimit();
    try {
      return await work();
    } finally {
      this.#stopLimit();
    }
  }

  #startLimit(): void {
    this.#stopLimit();
    if (this.#aborter.signal.aborted) return;
    const { stepTimeoutMs } = this.#options;
    this.#limit = setTimeout(() => {
      const error = new Error(`Step ${this.#next} took longer than ${stepTimeoutMs} ms.`);
      error.name = "TimeoutError";
      this.#end(error);
    }, stepTimeoutMs);
  }

  #stopLimit(): void {
    clearTimeout(this.#limit);
  }

  #end(reason: unknown): void {
    this.#stopLimit();
    this.#rejectEnded(reason);
    this.#aborter.abort(reason);
  }

  #unknownActions(): string[] {
    const { run, task } = this.#options;
    return this.#log.unknownActions().map((index) => `${run.id}/${task.id}/${index}`);
  }
}

function lostWorkers({ lostWorkers, step }: TaskState): FinalError {
  const error = new FinalError(`${lostWorkers} workers went silent while running step ${step}.`);
  error.name = "WorkerLostError";
  return error;
}

/**
 * An agent that forgets to await a step must fail only its own task. Without a
 * handler, the rejection would end the process and every other task in it.
 */
function mayFloat<Result>(step: Promise<Result>): Promise<Result> {
  step.catch(() => {});
  return step;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
