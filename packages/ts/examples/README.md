# Examples

Each file solves one problem from production and runs on its own. Models, payment providers and the like are replaced by a few lines of code, so you need no accounts. The comment at the top of each file says what it prints, and the tests check that it does.

Run them in `packages/ts` with Node.js 24, after `bun install` and `bun run rules` in the root of the repository:

```bash
node examples/guard-tools.ts
```

| Problem                                      | Example                                      | What it uses                                        |
| -------------------------------------------- | -------------------------------------------- | --------------------------------------------------- |
| A chat assistant can call dangerous tools    | [`guard-tools.ts`](guard-tools.ts)           | `authorize`, `approval`, `knownFailure()`, no swarm |
| A webhook arrives more than once             | [`receive-webhooks.ts`](receive-webhooks.ts) | The ID of a run                                     |
| A pull request is too large for one prompt   | [`review-changes.ts`](review-changes.ts)     | `task.delegate()`, helpers that fail                |
| The model provider is busy or down           | [`wait-for-models.ts`](wait-for-models.ts)   | `tryLater()`, another model                         |
| An agent goes around in circles              | [`cap-spending.ts`](cap-spending.ts)         | `budget`, `cost`                                    |
| The payment provider's reply never arrives   | [`pay-invoices.ts`](pay-invoices.ts)         | `recover`, `unknownActions`                         |
| A person answers days later                  | [`approve-releases.ts`](approve-releases.ts) | `pending`, `swarm.decide()`                         |
| Servers crash in the middle of a nightly job | [`survive-crashes.ts`](survive-crashes.ts)   | `postgresStreams()`, several processes              |
| You want a software factory                  | [`ship-features.ts`](ship-features.ts)       | All of the above in one run                         |

`survive-crashes.ts` needs a Postgres server. Its comment has the command that starts one.

In your own project, import from `@mthd/parade` where the examples import from `../src/index.ts`.
