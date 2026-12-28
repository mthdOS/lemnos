/** A failed attempt is tried again until one step has failed this many times. */
export const MAX_FAILURES = 3;
/**
 * After this many silent workers at one step, the next worker reports the task
 * as failed instead of running it. The task itself may be what stops them.
 */
export const MAX_LOST_WORKERS = 10;

export type ChildTask = { readonly agent: string; readonly input: unknown };
export type SavedError = { readonly name: string; readonly message: string };

/** Ends a task for good, because another attempt would end the same way. */
export class FinalError extends Error {}

/** How one task ended, as its parent and the run's caller see it. */
export type SettledTask =
  | { readonly status: "succeeded"; readonly result: unknown }
  | { readonly status: "failed"; readonly error: SavedError };

/**
 * One line in a run's stream. `op` is unique per line, so a line that was
 * written twice counts once. `claim` is the `op` of the claim that the writer
 * believes still holds the task; the line counts only if that is true.
 */
export type RunEvent = { readonly op: string } & (
  | {
      readonly type: "start";
      readonly principalId: string;
      readonly budget: number;
      readonly task: ChildTask;
    }
  | {
      readonly type: "claim";
      readonly task: string;
      readonly worker: string;
      /** The silent worker's claim that this one takes over from. */
      readonly replaces?: string;
    }
  | {
      readonly type: "spend";
      readonly task: string;
      readonly claim: string;
      readonly step: number;
      readonly amount: number;
    }
  | {
      readonly type: "delegate";
      readonly task: string;
      readonly claim: string;
      readonly step: number;
      readonly children: readonly ChildTask[];
    }
  | { readonly type: "hand-back"; readonly task: string; readonly claim: string }
  | {
      readonly type: "fail";
      readonly task: string;
      readonly claim: string;
      readonly error: SavedError;
      /** True when another attempt could not end differently. */
      readonly final: boolean;
      readonly unknownActions: readonly string[];
    }
  | {
      readonly type: "finish";
      readonly task: string;
      readonly claim: string;
      readonly result: unknown;
      readonly unknownActions: readonly string[];
    }
);

export type TaskState = {
  readonly id: string;
  readonly agent: string;
  readonly input: unknown;
  readonly parent: TaskState | undefined;
  status: "ready" | "claimed" | "waiting" | "settled";
  claim: { readonly op: string; readonly worker: string } | undefined;
  /** How many claims have counted. The latest one has this number. */
  attempts: number;
  /** The furthest step this task started, and what went wrong at that step. */
  step: number;
  failures: number;
  lostWorkers: number;
  /** Children that have not settled yet, while `status` is `"waiting"`. */
  unsettledChildren: number;
  outcome: SettledTask | undefined;
};

export const ROOT_TASK = "0";

export function childId(parent: string, step: number, index: number): string {
  return `${parent}.${step}.${index}`;
}

/**
 * The state of one run, worked out only from its stream. Every reader applies
 * the same lines in the same order, so all workers agree on who holds which
 * task without talking to each other. For that reason nothing here may depend
 * on a clock, on randomness, or on a worker's own settings.
 */
export class RunState {
  readonly tasks = new Map<string, TaskState>();
  readonly claimed = new Set<TaskState>();
  readonly unknownActions = new Set<string>();
  readonly ready = new ReadyTasks();
  started: Extract<RunEvent, { type: "start" }> | undefined;
  spent = 0;
  readonly #seen = new Set<string>();

  get outcome(): SettledTask | undefined {
    return this.tasks.get(ROOT_TASK)?.outcome;
  }

  holds(task: string, claim: string): boolean {
    return this.#heldBy(task, claim) !== undefined;
  }

  /** Whether `amount` more fits in the run's budget. */
  affords(amount: number): boolean {
    return this.started !== undefined && this.spent + amount <= this.started.budget;
  }

  /** Applies the next line. Returns whether it counted. */
  apply(event: RunEvent): boolean {
    if (this.#seen.has(event.op)) return false;
    this.#seen.add(event.op);

    if (event.type === "start") {
      if (this.started !== undefined) return false;
      this.started = event;
      this.#add(ROOT_TASK, event.task, undefined);
      return true;
    }
    if (event.type === "claim") return this.#claim(event);

    const task = this.#heldBy(event.task, event.claim);
    if (task === undefined) return false;
    switch (event.type) {
      case "spend":
        if (!this.affords(event.amount)) return false;
        this.spent += event.amount;
        this.#reached(task, event.step);
        return true;
      case "delegate":
        if (!this.affords(event.children.length)) return false;
        this.spent += event.children.length;
        this.#reached(task, event.step);
        this.#release(task, "waiting");
        task.unsettledChildren = event.children.length;
        for (const [index, child] of event.children.entries()) {
          this.#add(childId(task.id, event.step, index), child, task);
        }
        return true;
      case "hand-back":
        this.#release(task, "ready");
        return true;
      case "fail":
        task.failures += 1;
        if (event.final || task.failures >= MAX_FAILURES) {
          this.#settle(task, { status: "failed", error: event.error }, event.unknownActions);
        } else {
          this.#release(task, "ready");
        }
        return true;
      case "finish":
        this.#settle(task, { status: "succeeded", result: event.result }, event.unknownActions);
        return true;
    }
  }

  #claim(event: Extract<RunEvent, { type: "claim" }>): boolean {
    const task = this.tasks.get(event.task);
    if (task === undefined) return false;
    if (event.replaces === undefined) {
      if (task.status !== "ready") return false;
    } else {
      // Naming the claim it replaces makes a late takeover harmless: once the
      // task has changed hands, the name no longer matches.
      if (this.#heldBy(event.task, event.replaces) === undefined) return false;
      task.lostWorkers += 1;
    }
    this.ready.delete(task);
    task.status = "claimed";
    task.claim = { op: event.op, worker: event.worker };
    task.attempts += 1;
    this.claimed.add(task);
    return true;
  }

  #heldBy(id: string, claim: string): TaskState | undefined {
    const task = this.tasks.get(id);
    return task?.status === "claimed" && task.claim?.op === claim ? task : undefined;
  }

  #add(id: string, { agent, input }: ChildTask, parent: TaskState | undefined): void {
    const task: TaskState = {
      id,
      agent,
      input,
      parent,
      status: "ready",
      claim: undefined,
      attempts: 0,
      step: -1,
      failures: 0,
      lostWorkers: 0,
      unsettledChildren: 0,
      outcome: undefined,
    };
    this.tasks.set(id, task);
    this.ready.add(task);
  }

  /** Getting further than before is progress, so earlier failures stop counting. */
  #reached(task: TaskState, step: number): void {
    if (step <= task.step) return;
    task.step = step;
    task.failures = 0;
    task.lostWorkers = 0;
  }

  #release(task: TaskState, status: "ready" | "waiting" | "settled"): void {
    this.claimed.delete(task);
    task.claim = undefined;
    task.status = status;
    if (status === "ready") this.ready.add(task);
  }

  #settle(task: TaskState, outcome: SettledTask, unknownActions: readonly string[]): void {
    this.#release(task, "settled");
    task.outcome = outcome;
    for (const key of unknownActions) this.unknownActions.add(key);
    const { parent } = task;
    if (parent === undefined) return;
    parent.unsettledChildren -= 1;
    if (parent.unsettledChildren === 0) this.#release(parent, "ready");
  }
}

/** Ready tasks, with a random pick that costs the same however many there are. */
class ReadyTasks {
  readonly #tasks: TaskState[] = [];
  readonly #positions = new Map<TaskState, number>();

  add(task: TaskState): void {
    this.#positions.set(task, this.#tasks.length);
    this.#tasks.push(task);
  }

  delete(task: TaskState): void {
    const position = this.#positions.get(task);
    if (position === undefined) return;
    this.#positions.delete(task);
    const last = this.#tasks.pop()!;
    if (last === task) return;
    this.#tasks[position] = last;
    this.#positions.set(last, position);
  }

  /**
   * Finds a task that `accepts` allows, starting at a random one. Workers that
   * all started at the first task would keep claiming the same one.
   */
  pick(accepts: (task: TaskState) => boolean): TaskState | undefined {
    const start = Math.floor(Math.random() * this.#tasks.length);
    for (let i = 0; i < this.#tasks.length; i += 1) {
      const task = this.#tasks[(start + i) % this.#tasks.length]!;
      if (accepts(task)) return task;
    }
    return undefined;
  }
}
