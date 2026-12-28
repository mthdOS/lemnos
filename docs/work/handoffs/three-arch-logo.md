# feat/three-arch-logo

State: REVIEW
Branch: `feat/three-arch-logo`
Worktree: `../parade-wt/feat-three-arch-logo`
Base SHA: `5966124` (the tip of `refactor/rename-to-parade`)
Head SHA: the tip of this branch

## Goal

Give the docs site Parade's logo: three closed arches in line, with one circle in the front arch.

## Decisions

- An arch is an agent and its checks. The circle is the action, which runs once. The arches behind can take over.
- The logo is one colour: `#141414` on light backgrounds and `#f7f7f7` on dark ones. `logo.svg` is the light version because the site is always dark.
- Tab icons follow the browser's light or dark theme. Safari ignores the theme switch inside an SVG icon, so a small script in `base.astro` gives it a PNG.
- There is one Apple touch icon, at 180px. Devices scale it down. Windows tile icons are gone because only Internet Explorer and old Edge used them.

## Verification

- Docs: `bun run build`, `lint` and `format:check` pass. Root: `bun run typecheck`, `test` and `readme:check` pass.
- In Chromium, the logo shows on desktop, on a phone width and on the 404 page, and every icon link loads.
- The Safari script was run in Chromium with its browser check forced on. The icon follows the theme and survives a page change.

## Remaining

- The tab icon has not been checked on this site in Safari itself.
- The main checkout has an uncommitted `apps/docs/public/logo.svg` with a different drawing, which will conflict with this one.

## Next

Merge after `refactor/rename-to-parade`.
