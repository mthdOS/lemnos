# Invariants

## One execution path

Rule:
Every capability execution must use the same execution path.

Why:
A second path can skip a required check.

Failure example:
A convenience method calls a capability's `execute` function directly and skips approval.

## Application owns domain logic

Rule:
Parade must not embed business-specific behavior, and a capability's `execute` function must remain application code.

Why:
Only the application knows what a refund, cancellation, or document edit means.

Failure example:
Parade adds a refund policy that changes which payments an application may refund.

## Principal is explicit

Rule:
Every execution must include a non-empty `principalId` string, and Parade must not infer identity from global or process state.

Why:
Authorization and evidence need a clear actor.

Failure example:
Parade reads a module-level current user when the caller omits `principalId`.

## Validation precedes execution

Rule:
Invalid input must never reach authorization-sensitive or side-effecting application code.

Why:
Application code must receive validated input only.

Failure example:
An invalid refund amount reaches `refundPayment()` after authorization succeeds.

## Authorization precedes side effects

Rule:
An authorization failure must prevent capability execution. Parade must enforce the authorization boundary without becoming the application's IAM system.

Why:
The application owns policy, while Parade enforces the decision before effects occur.

Failure example:
Parade calls an email provider after the authorization hook returns `false`.

## Approval is fail-closed

Rule:
When an action requires approval, Parade must not execute it unless it obtains a valid approval decision.

Why:
Missing, invalid, rejected, or failed approval cannot authorize a side effect.

Failure example:
Parade executes a high-value refund because the approval provider timed out.

## An approval covers one exact action

Rule:
In a swarm, the first answer to an approval must be the only one that counts, and a yes must count only for the input that was shown to the person. Parade must save that an action waits before it asks. An approval without an answer must expire as rejected.

Why:
The person can answer days later, when another worker continues the task. What runs then must be what they saw.

Failure example:
A person approves a refund of $700, the agent computes $900 on its next attempt, and the old yes covers it.

## Application owns approval evidence

Rule:
Parade can accept optional approval evidence, but it must not present execution evidence as an approval audit record.

Why:
The application approval system owns evidence retention, access, and audit requirements.

Failure example:
An application assumes that `ExecutionStore` retained approval evidence that Parade discarded.

## Idempotency is explicit

Rule:
The capability, principal ID, and idempotency key must identify one intended operation. In `parade.execute()`, reuse with different validated input must fail as a conflict. In a swarm, only the input that was recorded first may run.

Why:
One execution identity cannot safely represent two actions.

Failure example:
One execution identity first refunds $10 and later refunds $100.

## Duplicate execution is prevented

Rule:
Concurrent or retried executions of the same operation must not independently perform the side effect. The one exception is an action in a swarm whose capability declares `recover: "repeat"`.

Why:
Retries and racing callers must not create duplicate effects.

Failure example:
Two requests with the same key both send the same email.

## Ambiguous outcomes are preserved

Rule:
When a side effect may have happened but completion cannot be proven, Parade must record the outcome as `unknown`.

Why:
`unknown` is not a failure. Retrying it without checking can repeat the side effect.

Failure example:
Parade converts a network failure after a remote refund request into `failed` and retries it automatically.

## Known failure is explicit

Rule:
Parade must classify a thrown or rejected `execute` call as `unknown` by default. Application code can select `failed` with `knownFailure(cause)`. When a swarm repeats an action, the outcome must stay `unknown` even then, because an earlier try may have gone through.

Parade must never infer this classification from an error class, message, or status code.

Why:
Only application code knows whether its side effect committed before an error surfaced. Inference from the error can cause an unsafe retry.

Failure example:
Parade treats any error whose message contains "declined" as `failed` without application code asserting that no side effect occurred.

## Cancellation is cooperative

Rule:
In TypeScript, Parade must use native `AbortSignal` semantics. In Rust, a caller cancels by dropping the future. Cancellation before capability execution must prevent the action.

Cancellation after capability execution begins must not imply rollback.

Why:
Cancellation can stop cooperation but cannot undo an already committed remote effect.

Failure example:
Parade reports a sent email as unsent because its signal aborted after the provider accepted it.

## Timeout is cooperative

Rule:
In TypeScript, `timeoutMs` must abort the effective `AbortSignal` after the configured duration. Rust has no `timeoutMs`. Parade must continue awaiting `execute()` until it settles.

Why:
Parade cannot forcibly stop application code. The capability or downstream API must observe the signal for the timeout to interrupt work.

Failure example:
Parade describes `timeoutMs` as a wall-clock limit even though an `execute()` function that ignores the signal can later return `succeeded`.

## An action is recorded before it runs

Rule:
In a swarm, Parade must record that an action is about to run before it runs. When that record has no outcome, or the outcome `unknown`, Parade may run the action again only if the capability declares `recover: "repeat"`, and only with the input that was recorded.

Why:
The worker that wrote the record may have died after the side effect. A different input under the same key could change what the service believes it did.

Failure example:
A worker dies after sending an email. The next one finds no outcome and sends it again.

## Only the stream decides who holds a task

Rule:
A worker's line about a task counts only while the claim it names holds the task. Run state must depend on nothing but the stream's lines and their order. It must not depend on the reader's clock, randomness, or a worker's settings. The expiry of an approval compares two times that are written in the lines. When a postponed task's time has come is up to the worker that claims it, and the claim counts whatever the time.

Why:
A frozen worker can wake up long after another took its task. All workers must reject it in the same way.

Failure example:
Two workers with different clocks each decide that the other's claim has expired.

## A worker never guesses what a line means

Rule:
Once a worker meets a line in a run's stream that it cannot read, it must apply nothing more from that stream. It must leave that run to other workers, and go on with the rest.

Why:
All workers must reach the same state from the same lines. One that skips a line would disagree with the others about who holds a task.

Failure example:
A new version writes a line that pauses a run. An old worker skips it and goes on sending emails.

## One task has one history

Rule:
Only the latest attempt at a task may add to its history, and every later attempt must see the same results. The one exception is news from an earlier attempt that an action succeeded.

Why:
Two attempts can get different answers from a model. A task that mixes them can act on a decision that it never made.

Failure example:
A frozen worker wakes up and saves step 4 on top of another worker's step 3.

## A run cannot exceed its budget

Rule:
The cost of a step must be taken from the run's budget before the step starts, and the step must not start when the budget cannot cover it.

Why:
Counting afterwards loses the cost of a worker that died, and a swarm can start many steps before the count catches up.

Failure example:
Two hundred workers each see one unit left and each start a step.

## Evidence is minimal

Rule:
The store contract must record only execution identity, claim state, input fingerprint, status, and the result or error.

Why:
A swarm keeps the results of steps in the task's own stream, because it needs them to carry on. The record of an action does not need them.

Failure example:
Parade stores arbitrary application events and conversation transcripts for every execution.

## Store semantics are atomic where required

Rule:
Claiming an idempotency key must provide enough atomicity to prevent duplicate execution under concurrency.

Why:
A check-then-create sequence can allow two side effects.

Failure example:
Two workers both observe that a key is absent and each create a claim.

## Framework neutrality

Rule:
Core types and execution code must not depend on an agent framework.

This restriction includes OpenAI, Anthropic, LangGraph, Vercel AI SDK, and MCP.

Why:
Parade must govern the same capability regardless of the caller.

Failure example:
A capability type requires an OpenAI tool-call object.

## Small public API

Rule:
Implementation code must remain internal, and a new public export requires a demonstrated caller requirement.

Why:
A small contract is easier to preserve and port.

Failure example:
Parade exports its lock, persistence, and error-normalization internals without a caller need.

## Platform features first

Rule:
Parade must use platform features, such as `AbortSignal` in TypeScript, before introducing Parade-specific equivalents.

Why:
Developers already know the platform features, and application code already accepts them.

Failure example:
Parade adds a custom cancellation token alongside `AbortSignal`.

## Human-readable implementation

Rule:
Names, files, types, and control flow must expose intent without requiring historical context.

Why:
Engineers must be able to change this code without breaking a check.

Failure example:
A public `process()` method hides validation, approval, and outcome recording behind unnamed helpers.

## Unknown states remain explicit

Rule:
Parade must not collapse distinct states when doing so could make unsafe behavior possible.

Why:
Callers need to distinguish a denied action, a failed action, and an ambiguous action.

Failure example:
The API reports both a rejected approval and a possibly committed remote timeout as `failed`.

An implementation that violates an invariant must change. Only a product decision can update an invariant.
