# Development

Commands for working on Parade itself. This repository uses Bun 1.3.11.

The rules in `packages/blood` are written in [Blood](https://github.com/anomalyco/blood) 0.0.25, which also needs `clang` and `wasm-ld`. Compile them first, and again after every change to them:

```bash
bun install --frozen-lockfile
bun run rules
```

TypeScript:

```bash
bun run format:check
bun run lint
bun run typecheck
bun run test
bun run build
bun run package:check
bun run package:smoke
```

Run tests with `bun run test`, which uses Vitest. `bun test` starts Bun's own runner, which lacks some fake-timer methods and reports false failures.

The rules, in `packages/blood`:

```bash
blood check
blood lint
blood test --release
```

Rust, in `packages/rs`:

```bash
cargo fmt --check
cargo clippy --all-features --all-targets -- -D warnings
cargo test --all-features
```

The tests of the store and the streams in Postgres need a server. Set `PARADE_POSTGRES_URL` to its address, or they are skipped. They create a schema of their own and delete it afterwards. The test that sends the same requests from both languages also needs `PARADE_RUST_STORE`, with the path of the example that `cargo build --all-features --example store` builds.

The documentation site, in `apps/docs`, has its own `package.json` and lockfile, and uses Bun 1.4.4. `apps/docs/README.md` explains how to run it, check it and put it online. It compiles its examples against `packages/ts/src`, so run its check after you change the public API or an error message:

```bash
bun run setup
bun run check
bun run build
```

Two checks need a running Ursula server that keeps its data on disk (`[raft.wal]` with a `path`). Set `PARADE_URSULA_URL` to its address, and the TypeScript and Rust tests also run against it. The crash test in `packages/ts/scripts/crash/test.ts` kills workers and the server, Ursula or Postgres, while a swarm is running, and explains its options at the top. `packages/ts/scripts/crash/ursula.toml` configures such a server, and the job `crash` in `.github/workflows/ci.yml` runs the crash test with it.

`packages/ts/README.md` must match the root `README.md`. Run `bun run readme:check` after editing either one.

A source file may have at most 400 lines. Run `bun run length:check` after adding code. CI does not run it yet.

Read `AGENTS.md` before making repository changes. Releases follow `docs/playbooks/release.md`.
