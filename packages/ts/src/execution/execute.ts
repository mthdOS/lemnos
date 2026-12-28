import { capabilityDefinition, type Capability } from "../capability.ts";
import { KnownFailure, ParadeConfigurationError } from "../errors.ts";
import { Machine } from "../rules.ts";
import { validateInput } from "../schema.ts";
import { spellInput } from "../store/fingerprint.ts";
import type { ExecutionStore, StoredExecution } from "../store/store.ts";
import type { ExecutionContext } from "./context.ts";
import type { ExecutionRequest } from "./request.ts";
import type { ExecutionEvidence, ExecutionResult } from "./result.ts";

/** Decides on one request that needs approval. Only `{ approved: true }` lets it run. */
export type ApproveHandler = (request: {
  readonly capability: string;
  readonly principalId: string;
  readonly input: unknown;
  readonly idempotencyKey: string;
}) => ApprovalDecision | Promise<ApprovalDecision>;

export type ApprovalDecision = { readonly approved: boolean; readonly evidence?: unknown };

export type ExecuteDependencies = {
  readonly store: ExecutionStore;
  readonly approve?: ApproveHandler;
  readonly timeoutMs?: number;
};

/** The events and replies of packages/blood/action.blood. */
type Signal = "live" | "aborted" | "broken";
type Answer = "yes" | "no" | "other";
type Event =
  | {
      type: "begin";
      capability: string;
      principalId: string;
      idempotencyKey: string;
      setup: object;
      signal: Signal;
    }
  | { type: "valid"; input: string; signal: Signal }
  | { type: "claimed"; signal: Signal }
  | { type: "answered"; answer: Answer; signal: Signal }
  | { type: "conflict" | "existing" | "gaveUp" | "executed" | "recorded" }
  | { type: "threw"; known: boolean };
type RuleError =
  | { from: "thrown" }
  | { from: "message"; message: string }
  | { from: "wrapped"; message: string };
type RuleOutcome = {
  status: ExecutionResult<unknown>["status"];
  error: RuleError | null;
};
type Step =
  | { do: "validate" | "wait" | "authorize" | "policy" | "approve" | "execute" | "done" }
  | { do: "claim"; inputFingerprint: string }
  | { do: "record" | "finish"; outcome: RuleOutcome };
type Ask = Step | { do: "refuse"; error: RuleError } | { do: "nothing" };

/**
 * Runs one request. The rules decide what happens and in which order; this
 * calls the application's functions and keeps the values that only JavaScript
 * can hold: the input, the result, and whatever was thrown.
 */
export async function executeCapability<Input, Result>(
  { store, approve, timeoutMs }: ExecuteDependencies,
  capability: Capability<Input, Result>,
  request: ExecutionRequest,
): Promise<ExecutionResult<Result>> {
  const definition = capabilityDefinition(capability);
  const { principalId, idempotencyKey } = request;
  const { signal, cleanup } = effectiveSignal(request.signal, timeoutMs);
  const action = new Machine<Event, Ask>("action");

  let evidence: ExecutionEvidence = {
    executionId: "",
    capability: capability.name,
    principalId,
    idempotencyKey,
    inputFingerprint: "",
  };
  let input!: Input;
  let result!: Result;
  let existing!: Promise<StoredExecution>;
  let recorded!: ExecutionResult<Result>;
  let began = false;
  let thrown: unknown;

  /** Never throws, because a caller may pass something that only looks like a signal. */
  const signalNow = (): Signal => {
    try {
      return signal.aborted ? "aborted" : "live";
    } catch (error) {
      thrown = error;
      return "broken";
    }
  };
  const errorOf = (
    error: RuleError | null,
    Kind: new (message: string, options?: ErrorOptions) => Error = Error,
  ): unknown => {
    if (error === null || error.from === "thrown") return thrown;
    return new Kind(error.message, error.from === "wrapped" ? { cause: thrown } : undefined);
  };
  const outcomeOf = ({ status, error }: RuleOutcome): ExecutionResult<Result> =>
    status === "succeeded"
      ? { status, result, evidence }
      : { status, error: errorOf(error), evidence };

  const answer = async (ask: Step): Promise<Event | ExecutionResult<Result>> => {
    switch (ask.do) {
      case "validate": {
        input = await validateInput(definition.input, request.input);
        // A validator cannot be cancelled, so the signal is read once it is done.
        const now = signalNow();
        return { type: "valid", input: now === "live" ? spellInput(input) : "", signal: now };
      }
      case "claim": {
        evidence = { ...evidence, inputFingerprint: ask.inputFingerprint };
        const { executionId: _, ...claim } = evidence;
        const claimed = await store.claim(claim);
        if (claimed.status === "existing") {
          existing = claimed.outcome;
          return { type: "existing" };
        }
        evidence = { ...evidence, executionId: claimed.executionId };
        if (claimed.status === "conflict") return { type: "conflict" };
        return { type: "claimed", signal: signalNow() };
      }
      case "wait":
        return (await settledOrAborted<Result>(existing, signal)) ?? { type: "gaveUp" };
      case "authorize":
        return answered(await definition.authorize({ principalId, input }));
      case "policy":
        return answered(policyAnswer(definition.approval!({ principalId, input })));
      case "approve": {
        const { name } = capability;
        const decision: unknown = await approve!({
          capability: name,
          principalId,
          input,
          idempotencyKey,
        });
        // Reads `approved` once, so that a getter cannot change its mind.
        return answered((decision as ApprovalDecision | null | undefined)?.approved);
      }
      case "execute": {
        began = true;
        const context: ExecutionContext = { principalId, idempotencyKey, signal };
        result = await definition.execute(input, context);
        return { type: "executed" };
      }
      case "record":
        recorded = outcomeOf(ask.outcome);
        await store.record(recorded);
        return { type: "recorded" };
      case "done":
        return recorded;
      case "finish":
        return outcomeOf(ask.outcome);
    }
  };
  const answered = (value: unknown): Event => ({
    type: "answered",
    answer: value === true ? "yes" : value === false ? "no" : "other",
    signal: signalNow(),
  });

  try {
    let event: Event = {
      type: "begin",
      capability: capability.name,
      principalId: textOf(principalId),
      idempotencyKey: textOf(idempotencyKey),
      setup: {
        hasPolicy: typeof definition.approval === "function",
        hasApprover: approve !== undefined,
      },
      signal: signalNow(),
    };
    for (;;) {
      const ask = action.step(event);
      if (ask.do === "refuse") throw errorOf(ask.error, ParadeConfigurationError);
      if (ask.do === "nothing") {
        throw new Error("Parade's rules did not expect the last event.");
      }
      try {
        const next = await answer(ask);
        if ("status" in next) return next;
        event = next;
      } catch (error) {
        thrown = error;
        event = { type: "threw", known: false };
        if (ask.do === "execute" && isKnownFailure(error)) {
          thrown = error.cause;
          event = { type: "threw", known: true };
        }
      }
    }
  } catch (error) {
    // Only a fault in the rules gets here after the action ran. It may have happened.
    if (!began) throw error;
    return { status: "unknown", error, evidence };
  } finally {
    action.free();
    cleanup();
  }
}

/** Checking the class of a thrown value can itself throw, for example on a Proxy. */
function isKnownFailure(error: unknown): error is KnownFailure {
  try {
    return error instanceof KnownFailure;
  } catch {
    return false;
  }
}

/** Callers outside the type system can pass anything. Blank text is refused. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * An `async` policy is a mistake: its Promise is not an answer, so approval is
 * needed. Its rejection must not end the process as an unhandled one.
 */
function policyAnswer(value: unknown): unknown {
  if (typeof (value as PromiseLike<unknown> | null | undefined)?.then === "function") {
    (value as PromiseLike<unknown>).then(undefined, () => {});
  }
  return value;
}

/** Waits for another caller's outcome. One that has arrived wins over an abort. */
async function settledOrAborted<Result>(
  outcome: Promise<StoredExecution>,
  signal: AbortSignal,
): Promise<ExecutionResult<Result> | undefined> {
  let stop!: () => void;
  const aborted = new Promise<undefined>((resolve) => (stop = () => resolve(undefined)));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return (await Promise.race([outcome, aborted])) as ExecutionResult<Result> | undefined;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The caller's signal and the time limit as one. `cleanup` stops the timer. */
function effectiveSignal(
  caller: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal: AbortSignal; cleanup: () => void } {
  const limit = new AbortController();
  if (timeoutMs === undefined) return { signal: caller ?? limit.signal, cleanup: () => {} };
  const timer = setTimeout(() => limit.abort(), timeoutMs);
  const signal = caller === undefined ? limit.signal : AbortSignal.any([caller, limit.signal]);
  return { signal, cleanup: () => clearTimeout(timer) };
}
