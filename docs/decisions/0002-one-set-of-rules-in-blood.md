# 0002: Keep the rules in one WebAssembly module, written in Blood

Status: accepted, 2026-12-28

## Context

Parade needs a Rust package next to the TypeScript one. The hard part of Parade is a small set of rules: when an action may run, who holds a task, which answer to an approval counts. Two copies of these rules would drift apart, and TypeScript and Rust workers must be able to share one swarm.

## Decision

1. **The rules live once, in `packages/blood`,** written in [Blood](https://github.com/anomalyco/blood) and compiled to one WebAssembly file that both packages ship.
2. **The rules do no I/O.** An event goes in, a list of things to do comes out. Clocks, random numbers, HTTP, and the application's functions stay in the host. This makes it possible to test every order of events.
3. **Rust runs the module with Wasmtime,** compiled ahead of time when the crate is built. It was the fastest of the runtimes we measured. TypeScript uses the engine that its platform has.
4. **If the rules crash after an action has begun, its outcome is `unknown`.**

## Alternatives

| | Time for one step of a small test module |
| --- | --- |
| Native code | 0.45 µs |
| Wasmtime | 0.8 µs |
| Wasmer with Cranelift | 0.96 µs |
| wasmi, an interpreter | 34 µs |

- **Linking natively.** It saves less than a microsecond per step, and one request to the stream server takes over a thousand times longer. It needs one build per platform, does not work on Cloudflare Workers, and a memory error in the rules could damage the application.
- **Writing the rules in Rust.** It works for both packages too, and has a more mature compiler. Blood was the project owner's choice.
- **One implementation per language with shared test cases.** The cases only find the differences that someone thought of.

## Consequences

- Building either package needs the Blood compiler. People who install a published package do not need it.
- Blood is young: version 0.0.25, without a formatter. The version and its checksum are pinned in `.github/actions/rules/action.yml`.
- The hosts are more than thin wrappers. Types, HTTP, and calling application code safely take more lines than the rules do.
