# rewrite-site

State: DONE
Branch: docs/rewrite-site
Worktree: ../kaji-wt/docs-rewrite-site
Owner: implementation
Base SHA: 875a070388abfe8e7576941526a03176b59f0e7b (feat/proof-example)
Head SHA: 01c73b777f8ce9e66535ca2db5ab3e8c773cd9d0

## Goal

Rewrite Kaji's public site (kaji.build) and package documentation to
exactly match the finalized v0 npm package, deleting stale content that
described an earlier "Alloy" agent-runtime product. Content only — the
apps/docs visual/component system was not redesigned.

## Decisions

- Final information architecture (10 content pages, within the
  6–10 target): `index`, `install`, `getting-started`; concepts:
  `capabilities`, `outcomes`, `idempotency`; guides:
  `authorization-and-approval`, `custom-store`; reference: `api`;
  examples: `refund`. Deleted entirely: `cli.mdx`, `reference-service.mdx`,
  `troubleshooting.mdx`, `architecture.mdx`, `integrations/` (3 files),
  and 7 stale `concepts/*.mdx` files describing sessions, events, the
  tool registry, providers, and the runtime loop — none of which exist
  in the actual package.
- Canonical product definition (from docs/product.md, unchanged):
  "Kaji is an embedded execution layer for safely turning
  agent-requested application actions into real state changes." Used
  verbatim in `content/index.mdx`, `packages/ts/README.md`, and the
  landing page description.
- Canonical quickstart: the exact `capability()`/`createKaji()`/
  `kaji.execute()` shape from docs/api.md and the finalized
  `examples/refund/src/app.ts`, including `knownFailure()`. No
  illustrative-but-inaccurate API shown anywhere.
- FAILED vs UNKNOWN wording: `failed` = "application code established
  that execution failed without the side effect committing"; `unknown`
  = "the side effect may have committed, but Kaji cannot prove the
  final result" — described explicitly as an epistemic state, not an
  error category, per the task's required wording.
- knownFailure() wording: documented as the one explicit exception to
  the `unknown` default; explicitly states Kaji never infers a known
  failure from error class, HTTP status, message, network failure,
  timeout, or cancellation.
- memoryStore() production disclaimer: stated in `content/guides/
custom-store.mdx` and `packages/ts/README.md` — process-local,
  in-memory, not durable, does not coordinate across processes or
  instances; a production deployment needs its own `ExecutionStore`.
- API-reference strategy: one page (`content/reference/api.mdx`)
  documenting exactly the root export list from `packages/ts/src/
index.ts` (`capability`, `createKaji`, `knownFailure`, `memoryStore`,
  plus every exported type). Explicitly states what is NOT exported
  (`unknownOutcome`, a `Kaji` type, any identity/session/event/workflow
  type) to prevent a reader from assuming a symbol exists.
- Code-snippet verification strategy: added `apps/docs/src/lib/
docs-snippets.type-test.ts`, a fixture compiling the critical
  documented snippets (quickstart, `knownFailure()` with `instanceof`
  narrowing, a custom `ExecutionStore` implementation, the `approve`
  handler shape) against the real `@irogane/kaji` package. Reused the
  existing `astro check` typecheck script (tsconfig already includes
  `**/*`) rather than building new tooling. `@irogane/kaji` (workspace:*)
  and `zod` added as `apps/docs` devDependencies for this purpose only.
- npm README source: `packages/ts/README.md` did not exist before this
  task; created it (158 lines) as the npm-facing README. Also added
  `packages/ts/LICENSE` (copied from the root `LICENSE`, unmodified)
  because `npm pack` only auto-includes a README/LICENSE physically
  present in the package directory, not the workspace root — confirmed
  by `npm pack --dry-run` showing 3 files (no README/LICENSE) before
  this change and 5 files (both present) after.
- Removed stale Alloy coupling: no `check-sync.mjs` or equivalent
  cross-repository sync script exists in this repository (verified by
  search) — nothing to remove there. All hardcoded stale references
  were in content/components instead: the sidebar's hardcoded
  `v0.3.0-alpha.1` version string and `enkyuan/alloy` GitHub links
  (sidebar, footer, doc edit-link), the sidebar's hardcoded
  `tocLabels` map for headings that no longer exist, and the landing
  page's install command/hero copy/diagram describing an event-sourced
  agent runtime instead of `kaji.execute()`.
- Public API change: **no**. `packages/ts/src/` is unmodified in this
  branch's diff (verified: only `apps/docs/`, `packages/ts/README.md`,
  `packages/ts/LICENSE`, the CI workflow, and the lockfile changed).
  No genuine contract mismatch was found between the documented API and
  the actual package exports, so the task was not blocked.

## Changed

- Deleted: `apps/docs/content/{cli,reference-service,troubleshooting,architecture}.mdx`,
  `apps/docs/content/integrations/` (3 files),
  `apps/docs/content/concepts/{event-bus,events,lifecycle,providers,runtime,session-state,tool-registry}.mdx`.
- Added: `apps/docs/content/concepts/{capabilities,outcomes,idempotency}.mdx`,
  `apps/docs/content/guides/{authorization-and-approval,custom-store}.mdx`,
  `apps/docs/content/reference/api.mdx`, `apps/docs/content/examples/refund.mdx`.
- Rewrote: `apps/docs/content/{index,install,getting-started}.mdx`.
- `apps/docs/src/data/navigation.ts`: new small IA (Overview/Introduction/
  Install/Getting Started; Concepts; Guides; Reference).
- `apps/docs/src/pages/index.astro`: full landing-page copy rewrite
  (hero, install command, what-is-Kaji, how-it-works, core guarantees,
  quickstart links); removed the stale Python/TypeScript two-column
  install section since there is no Python v0 path.
- `apps/docs/src/components/site/demo.astro`: the animated diagram now
  depicts `kaji.execute()`'s validate/claim/authorize/approval/execute/
  record/succeeded sequence instead of an event-sourced session/tool-call
  loop. Only the `runtimeLines` content array and the figcaption text
  changed; the animation/rendering logic is untouched.
- `apps/docs/src/components/navigation/sidebar.astro`: version string,
  GitHub link, and the hardcoded per-slug `tocLabels` map (removed;
  now uses each heading's real text).
- `apps/docs/src/components/site/footer.astro`,
  `apps/docs/src/layouts/docs.astro`: GitHub links updated to
  `enkyuan/kaji`.
- `apps/docs/PRODUCT.md`: rewrote positioning content to describe the
  actual v0 product; same section structure preserved.
- `apps/docs/README.md`: removed stale "beta/experimental surfaces"
  language; added a rule that docs must match `packages/ts/src/index.ts`.
- `apps/docs/package.json`: added `@irogane/kaji` (workspace:*) and
  `zod` devDependencies for the snippet fixture.
- `apps/docs/src/lib/docs-snippets.type-test.ts`: new snippet-verification fixture.
- `packages/ts/README.md`, `packages/ts/LICENSE`: new.
- `.github/workflows/typescript-package.yml`: added `@kaji/docs`
  `format:check`/`lint`/`typecheck`/`build` steps (previously the docs
  app had no CI coverage).
- `bun.lock`: updated for the new devDependencies.

## Invariants

- Small public surface / no doc/API drift: every `@irogane/kaji` import
  across all new content pages matches the real root export list
  exactly; the API reference page explicitly states what is not
  exported (`unknownOutcome`, `Kaji` type, any session/event/workflow
  type).
- Framework neutrality: no page implies an agent-framework, MCP, or
  model-provider dependency; "What Kaji is not" appears on the landing
  page, `content/index.mdx`, and `packages/ts/README.md`.
- Ambiguous outcomes are preserved / Known failure is explicit: both
  documented with the exact classification rule (`succeeded` /
  `knownFailure → failed` / anything else `→ unknown`), matching
  `docs/api.md` and the implementation in `packages/ts/src/execute.ts`.

## Verification

Run from `../kaji-wt/docs-rewrite-site` after a clean reinstall
(`rm -rf node_modules packages/*/node_modules examples/*/node_modules
apps/*/node_modules packages/ts/dist bun.lock`):

- `bun install`: passed, 1017 packages.
- `bun install --frozen-lockfile`: passed, no drift.
- `bun run format:check`: passed across `@irogane/kaji`,
  `@irogane/kaji-example-refund`, `@kaji/docs`.
- `bun run lint`: passed, 0 warnings/0 errors across all three.
- `bun --filter=@irogane/kaji run build` then `bun run typecheck`:
  passed, 0 errors across all three (docs: 30 files, including the new
  snippet fixture).
- `bun run test`: passed, 88/88 across 11 files.
- `bun run build`: passed — `@irogane/kaji` build, `@kaji/docs` 12
  pages (10 content routes + landing page + 404; the example has no
  build step).
- `bun run package:check`: passed (publint + attw esm-only).
- `bun run package:smoke`: passed.
- `bun run example:refund`: exit 0. Output unchanged from
  `feat/proof-example` (happy path succeeded; replay; ambiguous →
  unknown; unknown retry; declined → failed via `knownFailure`).
- `npm pack --dry-run` in `packages/ts`: tarball now contains
  `LICENSE`, `README.md`, `dist/index.d.mts`, `dist/index.mjs`,
  `package.json` (5 files) — previously 3 files with no README/LICENSE.
- Stale-term search: repo-wide grep for
  `Alloy|unknownOutcome|CapabilityRegistry|journal|ledger|coordinator|session|planner|workflow engine|tool registry|event-sourc|AgentBuilder|AgentRuntime|TurnResult|EventStore`
  — 24 matches across 15 files, all either valid current terminology
  (non-goal statements), an unrelated pre-existing test-fixture function
  also named `unknownOutcome()` in `memory-store.test.ts` (package-internal,
  not a product export), `window.sessionStorage` (unrelated browser API),
  or historical `docs/work/handoffs/*.md` files correctly preserved as
  historical record. Also searched for `enkyuan/alloy`, `0.3.0-alpha`,
  `irogane-kaji-0`, `kaji-serve`, and old subpath imports
  (`@irogane/kaji/{cli,testing,postgres}`) across `apps/docs` — zero
  matches.
- Internal links: grepped every `/docs/*` href and anchor fragment
  (`#createkaji`, `#knownfailure`, `#executioncontext`) against the
  actual generated build routes and `##`/`###` headings in content —
  all resolve. No broken links found.
- `git diff feat/proof-example -- packages/ts/src/`: empty — confirmed
  zero package source changes.

## Remaining

- No genuine public API/documentation contract mismatch was found;
  the task was not blocked.
- `packages/ts/LICENSE` duplicates the root `LICENSE` file content.
  This is intentional (npm's packing behavior requires a license file
  physically inside the packed directory) but means the two files must
  be kept in sync if the license ever changes; there is no automated
  check for that today.
- The docs app now depends on `@irogane/kaji` and `zod` as
  devDependencies solely for the snippet-verification fixture; these
  are not used by the shipped static site.

## Next

chore/npm-release.
