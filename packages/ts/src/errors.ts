/**
 * Thrown only when Parade cannot establish the execution boundary at all —
 * an invalid executor configuration, or a store failure before any
 * execution record exists. Every other outcome (denied, rejected, failed,
 * cancelled, unknown) is an ordinary `ExecutionResult`, not a thrown error;
 * see docs/api.md "Results and outcomes".
 */
export class ParadeConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ParadeConfigurationError";
  }
}

/**
 * Marks a capability's `execute` failure as definitively known rather than
 * ambiguous: application code is asserting that no side effect committed,
 * so Parade may settle `failed` instead of its safe `unknown` default. See
 * docs/invariants.md "Ambiguous outcomes are preserved" and "Known failure
 * is explicit".
 *
 * `knownFailure()` is the only way to opt out of `unknown`. Parade never
 * infers this from an error's class, message, or status code — only
 * application code that actually knows the remote side effect did not
 * commit may make this claim.
 */
export class KnownFailure extends Error {
  constructor(cause: unknown) {
    super("Capability execution failed with a definitively known outcome.", { cause });
    this.name = "KnownFailure";
  }
}

/**
 * Wraps `cause` so a capability's `execute` function can throw it to
 * report an ordinary, provably non-ambiguous failure (docs/api.md).
 *
 * Usage:
 * ```ts
 * execute: async (input, context) => {
 *   try {
 *     return await provider.charge(input);
 *   } catch (cause) {
 *     if (isDefinitelyDeclined(cause)) throw knownFailure(cause);
 *     throw cause; // stays unknown: the side effect may have committed
 *   }
 * },
 * ```
 */
export function knownFailure(cause: unknown): KnownFailure {
  return new KnownFailure(cause);
}

/** What `tryLater()` makes. The time is in milliseconds. */
export class TryLater extends Error {
  readonly afterMs: number;
  readonly forAtMostMs: number;

  constructor(cause: unknown, afterMs: number, forAtMostMs: number) {
    super("The step cannot be done yet.", { cause });
    this.name = "TryLater";
    this.afterMs = afterMs;
    this.forAtMostMs = forAtMostMs;
  }
}

/**
 * Wraps `cause` so the work of a `task.step()` can throw it when it cannot be
 * done yet, for example because a model is too busy. The task then waits
 * without a worker for at least `afterMs`, and the step runs again. That is not
 * a failure, and costs nothing.
 *
 * Once the step has been put off for `forAtMostMs`, one hour unless given, it
 * throws `cause` as if the work had thrown that itself.
 */
export function tryLater(
  cause: unknown,
  options: { readonly afterMs: number; readonly forAtMostMs?: number },
): TryLater {
  const { afterMs, forAtMostMs = 3_600_000 } = options;
  for (const [name, value] of Object.entries({ afterMs, forAtMostMs })) {
    if (!(value >= 0 && Number.isFinite(value))) {
      throw new ParadeConfigurationError(`tryLater() ${name} must be a number of at least 0.`);
    }
  }
  return new TryLater(cause, afterMs, forAtMostMs);
}

/** An error in the form that can be stored. */
export type SavedError = { readonly name: string; readonly message: string };

export function saveError(error: unknown): SavedError {
  if (error instanceof Error) return { name: textOf(error.name), message: textOf(error.message) };
  return { name: "Error", message: textOf(error) };
}

/** Anything can be thrown, even a value that has no text. */
function textOf(value: unknown): string {
  try {
    return String(value).toWellFormed();
  } catch {
    return "The error has no text.";
  }
}

export function loadError({ name, message }: SavedError): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}
