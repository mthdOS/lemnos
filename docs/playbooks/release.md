# Release playbook

How to take `@mthd/parade` from a green `main` to a published npm release.
No npm token is stored. CI stages a version through OIDC trusted publishing.
Only a human with 2FA can make a staged version public.

Pipeline:

```text
main
  → manual workflow dispatch (publish.yml, channel next|latest)
  → npm-release GitHub Environment, OIDC, full verification
  → npm private stage
  → human inspection
  → human approval with 2FA
  → public registry
  → verification, tag, GitHub release
  → first stable release only: the docs site says that the package is on npm
```

Requirements:

- npm CLI ≥ 11.15.0 locally (staged publishing GA, 2026-05-22); CI pins
  `npm@11.19.0`. Node ≥ 22.14 required by both staged and trusted publishing.
- Package exists on the registry with a trusted publisher configured for
  `publish.yml` and the `npm-release` environment. The workflow cannot stage a
  package that does not exist, so publish the first version by hand.
- Account 2FA enabled. Approval always requires 2FA; a granular token with
  "bypass 2FA" cannot approve a staged package.

## THE FIRST VERSION

npm can only stage a version of a package that exists, so the first one is published by hand:

1. Build the tarball from a clean checkout of `main`: `bun install --frozen-lockfile`, `bun run rules`, `bun run build`, then `npm pack ./packages/ts`.
2. Publish that file, with an account that may write to the `@mthd` organization: `npm publish ./mthd-parade-<version>.tgz --access public`.
3. On npmjs.com, add a trusted publisher to the package: repository `mthdOS/parade`, workflow `publish.yml`, environment `npm-release`. Allow only `npm stage publish`.
4. On GitHub, limit the `npm-release` environment to the `main` branch.
5. Go on with "Verify public registry" and "Finalize" below.

Every later version uses the steps from here on.

## PREPARE

1. Confirm the release source is `main`. The workflow fails on any other ref.
2. Confirm CI is green on the release commit.
3. Select the package version in `packages/ts/package.json`:
   - `next` channel: prerelease version only, e.g. `0.3.0-rc.1`.
   - `latest` channel: stable version only, e.g. `0.3.0`.
4. Commit the version bump to `main` through a reviewed PR.
5. Confirm the version does not already exist: `npm view @mthd/parade@<version>`.

## STAGE

1. Dispatch: GitHub → Actions → **npm release** → Run workflow → branch
   `main` → channel `next` or `latest`.
2. Wait for verification. The workflow runs format, lint, typecheck, the full
   test suite (including failure/concurrency semantics), build, publint,
   attw, and a tarball consumer smoke before any registry call.
3. The final step runs `npm stage publish <tarball> --tag <channel>
   --access public --provenance` on the exact tarball the gate validated
   (its sha256 is in the run summary) and writes the stage summary
   (package, version, channel, source sha, stage list) to the run
   summary. This stages the package privately; it cannot publish it.

## INSPECT

Run locally with an npm account that has write access to the package:

```sh
npm stage list @mthd/parade        # find the stage id
npm stage view <stage-id>           # metadata: version, tag, source
npm stage download <stage-id>       # fetch the exact staged tarball
```

Inspect the downloaded tarball:
```sh
shasum -a 256 *.tgz                 # compare with the run summary
tar -tzf *.tgz                      # file list must be package.json,
                                    # README.md, LICENSE, dist/*, rules/*
npm pack --dry-run                  # (on an extracted copy) sizes
```

Clean-install the downloaded stage and exercise it before approving:

```sh
mkdir /tmp/parade-verify && cd /tmp/parade-verify && npm init -y
npm pkg set type=module
npm install /path/to/staged.tgz
node -e "import('@mthd/parade').then(m => console.log(typeof m.createParade))"
```

Verify metadata: name `@mthd/parade`, expected version, dist-tag matches
the channel, `exports` points at `dist/index.mjs` + `dist/index.d.mts`,
zero runtime dependencies.

## APPROVE

Approval is interactive and always requires 2FA; CI cannot approve.

```sh
npm stage approve <stage-id>        # publishes to the registry
```

## VERIFY PUBLIC REGISTRY

After approval:

```sh
npm view @mthd/parade versions --json      # exact version present
npm view @mthd/parade dist-tags --json     # next → rc, latest → stable
npm view @mthd/parade@<version> dist.integrity
mkdir /tmp/parade-registry && cd /tmp/parade-registry && npm init -y && npm pkg set type=module
npm install @mthd/parade            # rc: npm install @mthd/parade@next
node -e "import('@mthd/parade').then(async m => {
  const parade = m.createParade({ store: m.memoryStore() });
  const cap = m.capability({ name: 't',
    input: { '~standard': { version: 1, vendor: 'smoke',
      validate: v => ({ value: v }) } },
    authorize: () => true, execute: i => i });
  const r = await parade.execute(cap, { idempotencyKey: 'k', principalId: 'p', input: 'x' });
  if (r.status !== 'succeeded') throw new Error(r.status);
  console.log('registry install OK');
})"
```

Also verify: a duplicate replay returns the recorded outcome,
`knownFailure` settles `failed`, and an unrecognized throw settles
`unknown` (see `docs/api.md` for the contract).

## FINALIZE

1. Tag the exact release commit with a signed annotated tag:
   `git tag -s v<version> <source-sha>`. Confirm the signature with
   `git tag -v v<version>` (must report a good signature), then
   `git push origin v<version>`. Unsigned or unverified tags are a defect;
   the repository sets `tag.gpgsign true` so plain `git tag` also signs.
2. Create the GitHub Release for the tag; attach the staged tarball sha256.
3. First stable release only: remove the note in
   `apps/docs/content/quickstart.mdx` that says the package is not on npm.
   Never remove it before `npm view @mthd/parade dist-tags` shows
   `latest` = the stable version.

## ROLLBACK / REJECTION

- Reject a staged candidate before approval:
  `npm stage reject <stage-id>` (2FA). Fix code, then re-stage.
- Staged versions occupy their semver slot: a rejected version number can
  be re-staged, but a PUBLISHED version number is permanent. If anything
  was already publicly published, fix forward with a NEW version; never
  try to overwrite or delete a published version.
- A bad stable release: publish a fix release and move `latest`
  (`npm dist-tag add @mthd/parade@<version> latest`). Do not remove
  versions from the registry.

## Invariants

- CI never publishes. The workflow's final action is `npm stage publish`.
- Every release tag is a GPG-signed annotated tag, verified locally with
  `git tag -v` before push; GitHub must show it as Verified.
- No npm token exists in the repository, CI, or docs. Staging authenticates
  with OIDC through the `npm-release` environment.
- Staging runs only from `main`, one release at a time, never concurrent.
- `latest` cannot carry a prerelease; `next` cannot carry a stable version.
- An existing public version is never staged, overwritten, or reused.
