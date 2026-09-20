# proof-example

State: DONE
Branch: feat/proof-example
Worktree: ../kaji-wt/feat-proof-example
Owner: implementation
Base SHA: db81821f053dd9950e8f602dfe1c9937ac3f1be1 (test/failure-semantics, post knownFailure)
Head SHA: 875a070388abfe8e7576941526a03176b59f0e7b

## Goal

Prove Kaji's public API end-to-end with a realistic state-changing refund example, consuming `@irogane/kaji` only through its public entry point.

## Decisions

- Design authority resolved the earlier BLOCKED state (docs/work/handoffs/proof-example.md, superseded by this file): keep arbitrary `execute()` rejection defaulting to `unknown`; add one minimal `knownFailure(cause)` marker so a capability can assert a definitively known, non-ambiguous failure. No `unknownOutcome()` was added — it would have been redundant with the existing safe default.
- `knownFailure()` lives in `packages/ts/src/errors.ts` as a factory over an internal `KnownFailure` class; only the factory is exported, not the class. `execute.ts`'s `runCapability()` recognizes it via `instanceof` and settles `failed` (using `cause.cause`, the original error); every other thrown/rejected `execute` call still settles `unknown`. No inference from error class/message/status code beyond this one explicit marker.
- Proof use case: payment refund, per task default.
- Validator: Zod (`zod@4.1.12`), example-only dependency; `@irogane/kaji` runtime dependencies are unchanged (still zero).
- Application authorization: `canRefund()` checks payment ownership (`payments.ownerOf(paymentId) === principalId`), entirely application-owned.
- Approval rule: `input.amount >= 500` requires approval; the example's `approve` handler deterministically approves.
- External-side-effect simulation: a fake in-memory payment provider (`examples/refund/src/payments.ts`) with its own idempotency-key-keyed commit map, independent of Kaji's `ExecutionStore`. `PaymentDeclinedError` models a definitively known pre-commit rejection; `AcknowledgementLostError` models a post-commit ambiguous result.
- Replay proof: same capability/principal/idempotency key/input returns the identical recorded `ExecutionResult` without a second call to the provider.
- Unknown-outcome proof: `payments.refund.ambiguous` throws an ordinary (non-`knownFailure`) error after the provider already committed the side effect; Kaji settles `unknown`, and retrying with the same idempotency key returns the same `unknown` result without re-invoking `execute` or duplicating the commit.
- Public API change: yes, one addition (`knownFailure`), made under explicit design-authority instruction after a documented BLOCKED state — not opportunistic.

## Changed

In `packages/ts` (also present on `test/failure-semantics`, carried into this branch):

- `src/errors.ts`: added `KnownFailure` (internal class) and exported `knownFailure(cause)`.
- `src/execute.ts`: `runCapability()` now settles `failed` for a thrown `KnownFailure`, `unknown` for everything else.
- `src/index.ts`: exports `knownFailure`.
- `tests/execution-failures.test.ts`: added a "known failure" describe block (knownFailure → failed; generic throw not misclassified; no auto-retry after known failure; unknown not re-executed on repeat).
- `tests/package.test.ts`: export snapshot now includes `knownFailure`.
- `scripts/smoke-package.ts`: packed-consumer import smoke test now imports and calls `knownFailure`.
- `docs/api.md`: added "Known failure" section and added `knownFailure` to the intended export list.
- `docs/invariants.md`: added "Known failure is explicit" invariant.

New in this branch:

- `package.json`: added `examples/*` to workspaces; added root script `example:refund`.
- `examples/refund/package.json`, `examples/refund/tsconfig.json`: example workspace package (deps: `@irogane/kaji` via `workspace:*`, `zod`; devDeps: `@types/node`, `oxfmt`, `oxlint`, `typescript`).
- `examples/refund/src/payments.ts`: fake payment provider, `PaymentDeclinedError`, `AcknowledgementLostError`, `committedRefundCount()` proof hook.
- `examples/refund/src/app.ts`: two capabilities (`payments.refund`, `payments.refund.ambiguous`), one `createKaji()`, five proof scenarios with `node:assert/strict` (happy path, replay, ambiguous → unknown, unknown retry, known failure → failed).
- `examples/refund/README.md`: what the example proves, how to run it, the application/Kaji boundary, and the `memoryStore()` non-durability disclaimer.
- `.github/workflows/typescript-package.yml`: added `bun --filter=@irogane/kaji-example-refund run typecheck` and `bun run example:refund` steps.

## Invariants

- Ambiguous outcomes are preserved (unchanged): any `execute` throw not wrapped in `knownFailure()` still settles `unknown`.
- Known failure is explicit (new): `failed` from an `execute`-stage error requires an explicit `knownFailure(cause)` throw; Kaji never infers this from error shape.
- One execution path, application owns domain logic, principal is explicit, validation precedes execution, authorization precedes side effects, approval is fail-closed, idempotency is explicit, duplicate execution is prevented: all demonstrated by the example without modification to those invariants.

## Verification

Run in `../kaji-wt/test-failure-semantics/packages/ts` before creating `feat/proof-example`:

- `bun run format:check`: passed.
- `bun run lint`: passed (0 warnings/errors).
- `bun run typecheck`: passed.
- `bun run test`: passed — 88 tests, 11 files (up from 84/11 before this change; 4 new known-failure tests).
- `bun run build`: passed.
- `bun run package:check`: passed (publint + attw esm-only).
- `bun run package:smoke`: passed (packed tarball install + ESM import + consumer typecheck, now exercising `knownFailure`).

Run in `../kaji-wt/feat-proof-example` (repo root) after building the example:

- `bun install --frozen-lockfile`: passed (1017 packages, no drift after initial resolve).
- `bun run format:check`: passed (`@irogane/kaji`, `@irogane/kaji-example-refund`, `@kaji/docs`).
- `bun run lint`: passed, 0 warnings/errors across all three packages.
- `bun run typecheck`: passed (`@irogane/kaji`, `@irogane/kaji-example-refund`, `@kaji/docs`).
- `bun run test`: passed, 88/88.
- `bun run build`: passed (`@irogane/kaji`, `@kaji/docs`; the example has no build step — it is a runnable script, not a publishable package).
- `bun run package:check`: passed.
- `bun run package:smoke`: passed.
- `bun run example:refund`: exit code 0. Output:
  ```
  refund completed: ref_001
  refund executions: 1
  duplicate replayed: true
  refund executions: 1
  ambiguous refund outcome: unknown
  ambiguous refund executions: 2
  retry outcome: unknown
  ambiguous refund executions: 2
  declined refund outcome: failed
  refund executions: 2
  ```
  All `node:assert/strict` assertions in `app.ts` passed (happy-path succeeded; replay `deepEqual` to the first result; ambiguous settles `unknown` with `AcknowledgementLostError`; retry `deepEqual` to the first ambiguous result with no additional provider commit; declined settles `failed` with `PaymentDeclinedError`, distinct from `unknown`).
- `examples/refund`: `bun run typecheck` passed standalone with zero `any`/`@ts-ignore`/`@ts-expect-error`.
- Packed-consumer check: reused `packages/ts/scripts/smoke-package.ts` (`node scripts/smoke-package.ts`), which packs `@irogane/kaji` via `npm pack`, installs the tarball into an isolated temp directory, imports it, and typechecks a consumer file — now covering `knownFailure`. Did not build a second packaging pipeline, per instructions.

## Remaining

- No known API or behavior debt.
- The example package does not have its own `build` script; it is intentionally a runnable script rather than a publishable artifact, consistent with "examples/ — executable proof of product value" in AGENTS.md's repository shape.

## Next

docs/rewrite-site (not started, per instructions). Continue the sequence test/failure-semantics → feat/proof-example → docs/rewrite-site → chore/npm-release → npm publish.
