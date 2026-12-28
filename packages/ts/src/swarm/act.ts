import { capabilityDefinition, type Capability, type Recovery } from "../capability.ts";
import { executeCapability } from "../execution/execute.ts";
import type { ExecutionEvidence, ExecutionResult } from "../execution/result.ts";
import { fingerprintInput } from "../store/fingerprint.ts";
import type { ExecutionStore } from "../store/store.ts";
import { validateInput } from "../schema.ts";
import { FinalError } from "./run.ts";
import { jsonProblem, loadError, saveError, type SavedOutcome, type TaskLog } from "./task-log.ts";

/** How often a lost outcome is asked for or repeated before a person must look. */
const RECOVERY_ATTEMPTS = 5;

type ActionRequest<Input, Result> = {
  readonly log: TaskLog;
  /** The step this action belongs to. */
  readonly index: number;
  readonly capability: Capability<Input, Result>;
  readonly input: unknown;
  readonly principalId: string;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
};

/**
 * Runs one action for a task that may be on its second attempt or later.
 *
 * The first attempt records that it is about to act. If an attempt finds such
 * a record without an outcome, the action may have happened, and only the
 * capability's `recover` can say what is safe to do next.
 */
export async function act<Input, Result>(
  request: ActionRequest<Input, Result>,
): Promise<ExecutionResult<Result>> {
  const { log, index, capability, signal } = request;
  const { recover } = capabilityDefinition(capability);

  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    const action = log.action(index);
    if (action?.outcome !== undefined && action.outcome.status !== "unknown") {
      return loadOutcome<Result>(action.outcome);
    }
    if (action !== undefined) {
      if (action.start.capability !== capability.name) {
        throw new FinalError(
          `Step ${index} already started the action "${action.start.capability}", but the agent now asks for "${capability.name}". Do work that can change between attempts inside task.step().`,
        );
      }
      if (recover === undefined || attempt >= RECOVERY_ATTEMPTS) {
        return loadOutcome<Result>(action.outcome ?? (await recordUnknown(request)));
      }
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
      if (recover !== "repeat") {
        await askWhetherItHappened(request, recover);
        continue;
      }
    }
    // A repeat sends the input that was recorded first. The service has
    // already tied the key to it, and it is what may have happened.
    await executeCapability({ store: actionStore(request, action !== undefined) }, capability, {
      input: action === undefined ? request.input : action.start.input,
      principalId: request.principalId,
      idempotencyKey: request.idempotencyKey,
      signal,
    });
  }
}

/**
 * Lets the ordinary execution path keep its claim and outcome in the task's
 * stream, so an action in a swarm passes the same checks in the same order as
 * one started through `parade.execute()`.
 */
function actionStore(request: ActionRequest<never, unknown>, isRepeat: boolean): ExecutionStore {
  const { log, index, capability, input } = request;
  return {
    async claim() {
      if (!isRepeat) {
        const executionId = crypto.randomUUID();
        // Throws when a later attempt has begun, so only one can start this.
        await log.append({
          type: "action-start",
          index,
          executionId,
          capability: capability.name,
          input,
        });
      }
      return { status: "claimed", executionId: log.action(index)!.start.executionId };
    },
    async record(outcome) {
      // Stopped before it ran. Another attempt decides what to do.
      if (outcome.status === "cancelled") return;
      // Whatever stopped this try says nothing about the one before it.
      const uncertain = isRepeat && outcome.status !== "succeeded";
      await recordOutcome(request, uncertain ? { ...outcome, status: "unknown" } : outcome);
    },
  };
}

async function askWhetherItHappened<Input, Result>(
  request: ActionRequest<Input, Result>,
  ask: Exclude<Recovery<Input, Result>, "repeat">,
): Promise<void> {
  const { capability, log, index, principalId, idempotencyKey, signal } = request;
  try {
    const definition = capabilityDefinition(capability);
    const input = await validateInput(definition.input, log.action(index)!.start.input);
    const found = await ask(input, { principalId, idempotencyKey, signal });
    if (found === undefined) return;
    const evidence = {
      ...evidenceOf(request),
      inputFingerprint: fingerprintInput(capability.name, input),
    };
    await recordOutcome(request, { status: "succeeded", result: found.result, evidence });
  } catch {
    // No answer is not a "no". The caller asks again or leaves it unknown.
  }
}

async function recordUnknown(request: ActionRequest<never, unknown>): Promise<SavedOutcome> {
  const error = new Error(
    "An earlier attempt started this action and its outcome was lost. Check whether it happened.",
  );
  await recordOutcome(request, { status: "unknown", error, evidence: evidenceOf(request) });
  return request.log.action(request.index)!.outcome!;
}

async function recordOutcome(
  { log, index }: ActionRequest<never, unknown>,
  outcome: ExecutionResult<unknown>,
): Promise<void> {
  let saved: SavedOutcome;
  if (outcome.status === "succeeded") {
    const problem = jsonProblem(outcome.result);
    saved =
      problem === undefined
        ? outcome
        : {
            status: "unknown",
            error: saveError(new Error(`The action ran, but its result is not JSON: ${problem}`)),
            evidence: outcome.evidence,
          };
  } else {
    saved = { ...outcome, error: saveError(outcome.error) };
  }
  await log.append({ type: "action-outcome", index, outcome: saved });
}

function evidenceOf(request: ActionRequest<never, unknown>): ExecutionEvidence {
  return {
    executionId: request.log.action(request.index)!.start.executionId,
    capability: request.capability.name,
    principalId: request.principalId,
    idempotencyKey: request.idempotencyKey,
    inputFingerprint: "",
  };
}

export function loadOutcome<Result>(saved: SavedOutcome): ExecutionResult<Result> {
  if (saved.status === "succeeded") return saved as ExecutionResult<Result>;
  return { ...saved, error: loadError(saved.error as ReturnType<typeof saveError>) };
}
