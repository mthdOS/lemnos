# feat/three-arch-logo

State: REVIEW
Branch: `feat/three-arch-logo`
Worktree: `../parade-wt/feat-three-arch-logo`
Base SHA: `99f310e` (`main`)
Head SHA: the tip of this branch

## Goal

Give the docs site Parade's logo: three closed arches in line, with one circle in the front arch.

## Decisions

- This logo replaces the angled coral mark in `logo.svg` as well as the coral arch in the tab icons.
- An arch is an agent and its checks. The circle is the action, which runs once. The arches behind can take over.
- The logo is one colour: `#141414` on light backgrounds and `#f7f7f7` on dark ones. `logo.svg` is the light version because the site is always dark.
- Tab icons follow the browser's light or dark theme. Safari ignores the theme switch inside an SVG icon, so a small script in `base.astro` gives it a PNG.
- There is one Apple touch icon, at 180px. Devices scale it down. Windows tile icons are gone because only Internet Explorer and old Edge used them.

## Verification

- Docs: `bun run build`, `typecheck`, `lint` and `format:check` pass. Root: `bun run readme:check` passes.
- The `@mthd/parade` tests and typecheck were not run on this base. They need `packages/ts/rules`, which only the `blood` compiler can build. This branch changes nothing under `packages/`.
- In Chromium, the logo shows on desktop, on a phone width and on the 404 page, and every icon link loads.
- The Safari script was run in Chromium with its browser check forced on. The icon follows the theme and survives a page change.

## Remaining

- The tab icon has not been checked on this site in Safari itself.

## Next

Open one page of the built site in Safari in light mode and check the tab icon.
