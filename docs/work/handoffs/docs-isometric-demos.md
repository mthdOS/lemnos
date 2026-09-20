# docs-isometric-demos

State: DONE
Branch: feat/docs-isometric-demos
Worktree: ../kaji-wt/feat-docs-isometric-demos
Owner: implementation
Base SHA: f1a5d8c (feat/docs-paper-shell)
Head SHA: d86612db37b8a6457235fdb4d2321913b7ec38f4

## Goal

Add a small, reusable isometric visual language for animated technical
figures explaining Kaji execution behavior, and build the three required
demonstrations (execution pipeline, duplicate execution, unknown
outcome) natively in Astro/SVG/CSS, without a graphics framework or any
package semantics change.

## Decisions

- Geometry: one fixed pseudo-isometric projection (`iso-geometry.ts`),
  not a true 3D matrix — `project()` maps grid `(col, row)` to a flat
  diamond plane; `blockFaces()` extrudes a constant 7px depth (within
  the 4–8px target) for exactly two visible side faces. No CSS 3D
  transforms, no WebGL, no rendering library.
- Primitive vocabulary, kebab-case filenames per explicit instruction:
  `iso-block.astro`, `flow-edge.astro`, `execution-token.astro`,
  `state-label.astro`, `figure-frame.astro`, `scenario-control.astro`,
  plus `iso-geometry.ts` and `demo-controller.ts`. No `Graph.ts`/
  `Scene.ts`/`Engine.ts`-style generic abstraction was introduced.
- Motion model: 100% JavaScript-driven via `demo-controller.ts`'s
  `runScenario()` (an ordered `Step[]` walked with `setTimeout` delays).
  There are zero CSS transitions or `@keyframes` anywhere in
  `demos.css` — every visual change is a discrete attribute/text
  mutation. `prefers-reduced-motion` collapses every step's delay to 0,
  so the same code path reaches the identical final state immediately.
- Outcome legibility: `succeeded`/`failed`/`unknown` are distinguished
  by text (StateLabel's own paragraph, always visible) and by a small
  glyph mark (`✓`/`×`/`?`) rendered on the settled token via
  `setOutcomeMark()`, not by color alone. Only the current edge/stage
  holds the accent color (`setCurrentEdge()`); earlier traversed edges
  fade to `--ink-soft` so a frozen frame shows one clear focus point.
- Fonts: Gambarino (headers, `--font-display`) and Satoshi (body,
  `--font-sans`/`--font-reading`) wired via `@font-face` in
  `global.css`, using the licensed WEB webfont files
  (woff2/woff for Gambarino; the variable woff2 + variable-italic woff2
  for Satoshi, covering weights 300–900 in two files rather than
  bundling every static weight cut).
- Demo 1 (execution pipeline) is wired into the homepage's existing
  reserved `future-demo` figure slot in `index.astro`, replacing the
  empty placeholder; the now-dead `.future-demo` CSS (grid placeholder
  styling) was removed. Demo 2 and Demo 3 are built as standalone
  components (`duplicate-demo.astro`, `unknown-demo.astro`) but are not
  wired into any content page in this task, since documentation content
  itself belongs to `docs/rewrite-site` and this base branch's content
  pages are still the archived pre-rewrite MDX.
- Scenario semantics are derived from the real, finalized Kaji v0
  contract (docs/api.md / packages/ts/src): the pipeline settles
  `failed` only via an explicit `knownFailure()`-style path and
  `unknown` for every other post-`execute()` ambiguity; a duplicate
  request never re-enters `execute` while the first is running or after
  it has settled; an unknown outcome's retry never crosses back into
  the remote side. Demo 4 (ownership layering) was not built — the
  first three already reached the intended size, and adding it would
  have increased scope without being required.
- No hydrated island framework was needed; all interactivity is a
  single inline `<script type="module">` per demo using
  `document.querySelectorAll`, matching the existing site's pattern
  (`components/content/scripts.astro`) of small vanilla TypeScript
  enhancements rather than a client component framework.

## Changed

- `apps/docs/public/fonts/gambarino/Gambarino-Regular.{woff2,woff}`,
  `apps/docs/public/fonts/satoshi/Satoshi-Variable{,Italic}.woff2`: new,
  licensed webfont files.
- `apps/docs/src/styles/global.css`: added `@font-face` declarations and
  `--font-display` token; changed `--font-sans`/`--font-reading` to
  Satoshi; applied `--font-display` to `h1`–`h4` and
  `.doc-content h2/h3/h4` (previously forced `--font-sans`); removed the
  now-unused `.future-demo` rule block and its mobile override.
- `apps/docs/src/components/demos/`: new directory —
  `iso-geometry.ts`, `demos.css`, `iso-block.astro`, `flow-edge.astro`,
  `execution-token.astro`, `state-label.astro`, `figure-frame.astro`,
  `scenario-control.astro`, `demo-controller.ts`, `execution-demo.astro`,
  `duplicate-demo.astro`, `unknown-demo.astro`.
- `apps/docs/src/pages/index.astro`: wired `<ExecutionDemo />` into the
  reserved figure slot.

No file under `packages/ts/src/`, `packages/ts/tests/`, `examples/`, or
any `package.json`/`apps/docs/package.json` changed (`git diff
feat/docs-paper-shell -- packages/ts/src/` and `-- **/package.json` are
both empty). `bun.lock` differs only by routine transitive dev-tooling
resolution drift from a clean reinstall, not an added dependency.

## Invariants

- No Kaji package semantics were touched; the demos model the existing
  frozen `succeeded`/`failed`/`unknown` contract, they do not define it.
- Reduced-motion parity: the same `Step[]` runs regardless of
  `prefers-reduced-motion`; only the delay collapses. No branch of the
  code produces a different final state under reduced motion.
- Accessibility: every figure has a real (`aria-labelledby`) caption, a
  permanently visible text explanation independent of the animation, and
  a live textual state readout; the animated SVG itself is
  `aria-hidden="true"` (no redundant/contradictory `role="img"`).

## Verification

Run in `../kaji-wt/feat-docs-isometric-demos` after a clean reinstall
(`rm -rf node_modules packages/*/node_modules examples/*/node_modules
apps/*/node_modules packages/ts/dist bun.lock`):

- `bun install`: passed, 1033 packages.
- `bun install --frozen-lockfile`: passed, no drift.
- `bun run format:check`: passed across `@irogane/kaji`,
  `@irogane/kaji-example-refund`, `@kaji/docs`.
- `bun run lint`: passed, 0 warnings/0 errors across all three
  (`@kaji/docs`: 35 files, 72 rules).
- `bun run typecheck`: passed, 0 errors/0 warnings/0 hints across all
  three (`@kaji/docs`: 36 files, including the 3 new demo components and
  their inline scripts).
- `bun run test`: passed, 88/88 across 11 files — unaffected by this
  docs-only change.
- `bun run build`: passed — `@irogane/kaji` build; `@kaji/docs` 19
  pages (this base branch's archived content set; no route regressed).
- `bun run package:check` / `bun run package:smoke`: passed.
- `bun run example:refund`: exit 0, all five proof scenarios intact.
- Manual: started the dev server and fetched `/` directly — the
  execution-pipeline figure (`Fig. 01`, "Execution pipeline") renders in
  the homepage HTML. Rendered a temporary preview route (not committed)
  with all three demos to inspect the generated SVG markup directly:
  every `IsoBlock` polygon has valid, non-degenerate coordinates; the
  unknown-demo's LOCAL/REMOTE divider and labels sit at the correct x
  position relative to the STORE/EXECUTE (`x < 230`) vs. PROVIDER
  (`x ≈ 230–312`) blocks; scenario buttons render correct initial
  `aria-pressed` state. The temporary route was deleted before
  committing.
- Independent design-critique subagent reviewed the implementation
  against the task's 8 review questions (composition, causality,
  motion restraint, depth subtlety, paper-native tokens, static-frame
  legibility, label-over-decoration, UNKNOWN legibility). Verdict:
  strong pass with 5 concrete findings, all addressed: outcome legible
  by glyph/shape (not only color) via `setOutcomeMark()`; removed the
  one continuous-tween CSS transition on the token; added
  `setCurrentEdge()` so only the current edge holds full accent;
  collapsed redundant intermediate "running" label steps; fixed a
  transform-composition bug in `execution-token.astro` (the label
  previously carried both absolute `x`/`y` and a separate `transform`
  that only worked by coincidence — both the token and its label now
  share exactly one `transform` string, set consistently via
  `setAttribute`).
- Dependency/package-change check: `git diff feat/docs-paper-shell --
packages/ts/src/` and `-- '**/package.json'` are both empty.

## Remaining

- Demo 2 (`duplicate-demo.astro`) and Demo 3 (`unknown-demo.astro`) are
  built and typecheck/build clean but are not yet referenced from any
  content page — they have no route to render on until
  `docs/rewrite-site` rebuilds the content pages on top of this paper
  shell. This is expected: content authorship is explicitly out of
  scope for this task.
- Demo 4 (ownership layering) was intentionally not built, per the
  task's own instruction to skip it if the first three remain small.
- No known defect in the shipped geometry, motion, or accessibility
  contract.

## Next

docs/rewrite-site (to author the content pages that will host Demo 2
and Demo 3, and to reconcile this paper shell's still-archived legacy
MDX content with the current Kaji v0 documentation).
