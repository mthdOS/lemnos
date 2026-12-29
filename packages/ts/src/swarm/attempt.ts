import { capabilityDefinition, type Capability } from "../capability.ts";
import { loadError, saveError, TryLater, type SavedError } from "../errors.ts";
import { executeCapability, type ApproveHandler } from "../execution/execute.ts";
import { InvalidInputError, validateInput, type StandardSchemaV1 } from "../schema.ts";
import { fingerprintInput, UnfingerprintableValueError } from "../store/fingerprint.ts";
import type { ExecutionStore, StoredExecution } from "../store/store.ts";
import { writerOf, type Streams, type StreamWriter } from "../streams/streams.ts";
import { DAY_MS, isPending, type SwarmApproveHandler } from "./approval.ts";
import { agentDefinition, type AgentDefinition, type Task } from "./agent.ts";
import { checkedPlaces, placesFor } from "./limits.ts";
import { toJson, type AttemptAsk, type AttemptEvent, type Call, type Limit } from "./protocol.ts";

type AttemptOptions = {
  readonly streams: Streams;
  readonly agents: ReadonlyMap<string, AgentDefinition<StandardSchemaV1, unknown>>;
  readonly limits: readonly Limit[];
  readonly approve: SwarmApproveHandler | undefined;
  readonly stepTimeoutMs: number;
  readonly onError: (error: unknown) => void;
  readonly tell: (event: AttemptEvent, cause?: unknown) => void;
  readonly onForgotten: () => void;
};

type Settle<Value> = {
  readonly resolve: (value: Value) => void;
  readonly reject: (error: unknown) => void;
};

type Step = Extract<Call, { type: "step" }>;
type Reply = Extract<AttemptAsk, { do: "claimed" | "recorded" | "askPerson" | "decided" }>;
type Claimed = Extract<Reply, { do: "claimed" }>;
type ActionAsk = Extract<AttemptAsk, { do: "execute" | "recover" }>;
type AnyCapability = Capability<unknown, unknown>;

/**
 * What only JavaScript can do for one attempt at a task: call the agent, the
 * work of its steps and its capabilities, and stop them at the time limit.
 */
export class Attempt {
  readonly #options: AttemptOptions;
  readonly #aborter = new AbortController();
  #limit: ReturnType<typeof setTimeout> | undefined;
  #principalId = "";
  /** An attempt logs to one stream only: its task's. */
  #write: StreamWriter | undefined;
  /** The agent's call that has not been answered, and what it needs. */
  #call: Settle<unknown> | undefined;
  #work: () => unknown = () => undefined;
  #capability!: AnyCapability;
  /** What the execution asked the rules last, if they have not answered. */
  #question: Settle<Reply> | undefined;

  constructor(options: AttemptOptions) {
    this.#options = options;
  }

  perform(ask: AttemptAsk, cause: unknown): void {
    switch (ask.do) {
      case "log":
        void this.#log(ask);
        return;
      case "sleep":
        setTimeout(() => this.#options.tell({ type: "woke", wake: ask.wake }), ask.ms);
        return;
      case "run":
        this.#principalId = ask.principalId;
        this.#startLimit();
        void this.#run(ask);
        return;
      case "work":
        this.#startLimit();
        void this.#doWork();
        return;
      case "execute":
        this.#startLimit();
        void this.#execute(ask);
        return;
      case "recover":
        this.#startLimit();
        void this.#recover(ask);
        return;
      case "claimed":
      case "askPerson":
      case "decided":
      case "recorded":
        this.#question?.resolve(ask);
        return;
      case "storeFailed":
        this.#question?.reject(cause ?? loadError(ask.error));
        return;
      case "answer":
        this.#startLimit();
        if (ask.error === undefined) this.#call?.resolve(ask.result);
        else this.#call?.reject(loadError(ask.error));
        return;
      case "rethrow":
        this.#startLimit();
        this.#call?.reject(cause);
        return;
      case "abort":
        this.#stopLimit();
        this.#aborter.abort(cause ?? loadError(ask.error));
        return;
      case "report":
        this.#options.onError(cause ?? loadError(ask.error));
        return;
      case "forget":
        this.#options.onForgotten();
    }
  }

  /** Writes a line, and tells the rules everything up to and including it. */
  async #log(ask: Extract<AttemptAsk, { do: "log" }>): Promise<void> {
    const { streams, tell } = this.#options;
    const { reason } = ask;
    try {
      this.#write ??= writerOf(streams, ask.stream);
      const { events, offset } = await this.#write([ask.line], ask.offset);
      tell({ type: "logged", reason, lines: events, offset });
    } catch (error) {
      tell({ type: "notLogged", reason, error: saveError(error) }, error);
    }
  }

  async #run(ask: Extract<AttemptAsk, { do: "run" }>): Promise<void> {
    const agent = this.#options.agents.get(ask.agent)!;
    let input: unknown;
    try {
      input = await validateInput(agent.input, ask.input);
    } catch (error) {
      const message = `Invalid input for agent "${agent.name}": ${saveError(error).message}`;
      this.#finish({ type: "crashed", error: { name: "Error", message }, isFinal: true });
      return;
    }
    try {
      this.#finish({ type: "returned", ...toJson(await agent.run(input, this.#task(ask))) });
    } catch (error) {
      this.#finish({ type: "crashed", error: saveError(error), isFinal: false }, error);
    }
  }

  async #doWork(): Promise<void> {
    try {
      this.#finish({ type: "worked", ...toJson(await this.#work()) });
    } catch (error) {
      if (error instanceof TryLater) {
        const { afterMs, forAtMostMs, cause } = error;
        const now = Date.now();
        const postponed = { type: "postponed", afterMs, forAtMostMs, now } as const;
        this.#finish({ ...postponed, error: saveError(cause) }, cause);
        return;
      }
      this.#finish({ type: "threw", error: saveError(error) }, error);
    }
  }

  /**
   * Lets the ordinary execution path keep its claim and outcome in the task's
   * stream, so an action in a swarm passes the same checks in the same order
   * as one started through `parade.execute()`.
   */
  async #execute({ input, idempotencyKey }: ActionAsk): Promise<void> {
    const store: ExecutionStore = {
      claim: async ({ inputFingerprint }) => {
        const reply = await this.#askRules({ type: "claiming", inputFingerprint });
        return { status: "claimed", executionId: (reply as Claimed).executionId };
      },
      record: async (outcome) => void (await this.#askRules(recording(outcome))),
    };
    const { approve } = this.#options;
    const askOnce: ApproveHandler = async (request) => {
      const reply = await this.#askRules({ type: "approving" });
      if (reply.do === "decided") return { approved: reply.approved };
      const { approvalId } = reply as Extract<Reply, { do: "askPerson" }>;
      const decision = await this.#whileRunning(async () => approve!({ ...request, approvalId }));
      if (isPending(decision)) {
        const { expiresInMs = DAY_MS } = decision;
        // The task gives up its worker here. Whoever takes it next runs the action again.
        return this.#askRules({ type: "pending", expiresAt: Date.now() + expiresInMs }) as never;
      }
      // The stream says that nothing has run, which is about to change.
      if (decision?.approved === true) await this.#askRules({ type: "approved" });
      return decision;
    };
    const dependencies = { store, ...(approve === undefined ? {} : { approve: askOnce }) };
    try {
      await executeCapability(dependencies, this.#capability, {
        input,
        ...this.#context(idempotencyKey),
      });
      this.#options.tell({ type: "executed" });
    } catch (error) {
      const isRefused =
        error instanceof InvalidInputError || error instanceof UnfingerprintableValueError;
      this.#finish({ type: isRefused ? "refused" : "threw", error: saveError(error) }, error);
    }
  }

  #askRules(event: AttemptEvent): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.#question = { resolve, reject };
      this.#options.tell(event);
    });
  }

  /** Never settles if the attempt has ended meanwhile, so an old answer cannot count. */
  async #whileRunning<Result>(ask: () => Promise<Result>): Promise<Result> {
    try {
      return await ask();
    } finally {
      if (this.#aborter.signal.aborted) await new Promise(() => {});
    }
  }

  async #recover({ input: recordedInput, idempotencyKey }: ActionAsk): Promise<void> {
    const { name } = this.#capability;
    const { input: schema, recover } = capabilityDefinition(this.#capability);
    try {
      const input = await validateInput(schema, recordedInput);
      const context = this.#context(idempotencyKey);
      const found = typeof recover === "function" ? await recover(input, context) : undefined;
      if (found !== undefined) {
        const inputFingerprint = fingerprintInput(name, input);
        this.#options.tell({ type: "found", inputFingerprint, ...toJson(found.result) });
        return;
      }
    } catch {
      // No answer is not a "no". The rules ask again or leave it unknown.
    }
    this.#options.tell({ type: "notFound" });
  }

  #context(idempotencyKey: string) {
    return { principalId: this.#principalId, idempotencyKey, signal: this.#aborter.signal };
  }

  #task({ run, task }: Extract<AttemptAsk, { do: "run" }>): Task {
    return {
      id: task,
      runId: run,
      principalId: this.#principalId,
      signal: this.#aborter.signal,

      step: (name, work, { cost = 1, needs = [] } = {}) => {
        if (!(cost >= 0 && Number.isFinite(cost))) {
          return mayFloat(
            Promise.reject(new Error("task.step() cost must be a number of at least 0.")),
          );
        }
        const call: { -readonly [Key in keyof Step]: Step[Key] } = {
          type: "step",
          name: name.toWellFormed(),
          cost,
        };
        try {
          if (needs.length > 0) {
            call.needs = checkedPlaces(`Step "${name}"`, needs, this.#options.limits, "calls");
          }
        } catch (error) {
          return mayFloat(Promise.reject(error));
        }
        const start = () => (this.#work = work);
        return this.#ask(call, start) as Promise<never>;
      },

      act: (capability, input) => {
        const { recover } = capabilityDefinition(capability);
        const { result, ...problem } = toJson(input);
        const call: Call = {
          type: "act",
          name: capability.name,
          recovery: recover === undefined ? "none" : recover === "repeat" ? "repeat" : "ask",
          input: result,
          ...problem,
        };
        const start = () => (this.#capability = capability as unknown as AnyCapability);
        const saved = this.#ask(call, start) as Promise<StoredExecution>;
        return mayFloat(saved.then(loadOutcome)) as Promise<never>;
      },

      delegate: (agent, inputs) => {
        const definition = agentDefinition(agent as never);
        const { name } = definition;
        const { result, ...problem } = toJson(inputs);
        const saved = (result as unknown[] | undefined) ?? [];
        const children = inputs.map((_, index) => ({ agent: name, input: saved[index] }));
        const call = { type: "delegate", agent: name, ...problem } as const;
        const settled =
          definition.needs === undefined
            ? this.#ask({ ...call, children })
            : Promise.all(
                children.map(async (child) => {
                  const needs = await placesFor(definition, child.input, this.#options.limits);
                  return { ...child, needs };
                }),
              ).then((limited) => this.#ask({ ...call, children: limited }));
        return mayFloat(settled.then((all) => (all as Saved[]).map(loadOutcome))) as Promise<never>;
      },
    };
  }

  /** Never resolves once the attempt has ended, so the agent stops where it is. */
  #ask(call: Call, start: () => void = () => {}): Promise<unknown> {
    if (this.#aborter.signal.aborted) return new Promise(() => {});
    return mayFloat(
      new Promise((resolve, reject) => {
        start();
        this.#call = { resolve, reject };
        this.#finish({ type: "called", call });
      }),
    );
  }

  /** Tells the rules that the application's code has stopped running for now. */
  #finish(event: AttemptEvent, cause?: unknown): void {
    this.#stopLimit();
    this.#options.tell(event, cause);
  }

  #startLimit(): void {
    this.#stopLimit();
    if (this.#aborter.signal.aborted) return;
    const { stepTimeoutMs: ms, tell } = this.#options;
    this.#limit = setTimeout(() => tell({ type: "timedOut", ms }), ms);
  }

  #stopLimit(): void {
    clearTimeout(this.#limit);
  }
}

type Saved = { readonly status: string; readonly error?: unknown };

function recording(outcome: StoredExecution): AttemptEvent {
  const type = "recording";
  if (outcome.status !== "succeeded") {
    return { type, outcome: { ...outcome, error: saveError(outcome.error) } };
  }
  const { result, ...problem } = toJson(outcome.result);
  return { type, outcome: { ...outcome, result }, ...problem };
}

/** A saved outcome, with a real error in place of the saved one. */
export function loadOutcome<Outcome extends Saved>(saved: Outcome): Outcome {
  if (saved.status === "succeeded") return saved;
  return { ...saved, error: loadError(saved.error as SavedError) };
}

/**
 * An agent that forgets to await a step must fail only its own task. Without a
 * handler, the rejection would end the process and every other task in it.
 */
function mayFloat<Result>(step: Promise<Result>): Promise<Result> {
  step.catch(() => {});
  return step;
}
