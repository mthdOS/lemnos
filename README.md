<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade. Build durable agent swarms. Four servers around one shared store of saved steps. One server has crashed and its connection is broken. Another continues its task from the steps in the store.">
</picture>
<br><br>

**A TypeScript framework for running agent swarms.**

It runs your agents on your own compute, saves the result of every step, and checks your rules before every action. If a server crashes, another continues from the saved state.

## Install

You need Node.js 22 or newer, and [Bun](https://bun.sh) to install the packages.

```bash
bun add @mthd/parade zod
```

## Usage

Here a lead agent gives each pull request to a reviewer, and the reviewers may merge. Save this as `merges.mjs`:

```js
import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// An action is one of your functions, plus the rules for calling it.
const mergePull = capability({
  name: "pulls.merge",
  input: z.object({ pull: z.number(), lines: z.number() }),
  authorize: ({ principalId }) => principalId === "merge_bot",
  approval: ({ input }) => input.lines > 100, // Larger changes need a person's approval.
  execute: ({ pull }) => {
    console.log(`Merging #${pull}`); // Call your Git host here.
  },
});

const change = z.object({ pull: z.number(), lines: z.number(), diff: z.string() });

const reviewer = agent({
  name: "reviewer",
  input: change,
  run: async ({ pull, lines, diff }, task) => {
    // step() saves its result, but can run again after a crash. Call your language model here.
    const problem = await task.step("review", () =>
      diff.includes("password") ? "It logs a password" : null,
    );
    if (problem !== null) return problem;

    const outcome = await task.act(mergePull, { pull, lines });
    return outcome.status;
  },
});

const lead = agent({
  name: "lead",
  input: z.array(change),
  run: (changes, task) => task.delegate(reviewer, changes),
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, reviewer] });
const worker = swarm.work();

const run = await swarm.start(lead, {
  runId: "pulls-monday",
  principalId: "merge_bot",
  budget: 100, // step(), act() and each pull request cost 1.
  input: [
    { pull: 41, lines: 12, diff: "+ total = sum(prices)" },
    { pull: 42, lines: 3, diff: "+ console.log(password)" },
  ],
});

const { result } = await run.outcome();
console.log(result.map((review) => review.result));
await worker.stop();
```

Run it with `node merges.mjs`:

```text
Merging #41
[ 'succeeded', 'It logs a password' ]
```

The [examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) solve nine problems from production, from a busy model to a software factory.

To run an action from your own code, without a swarm, use [`createParade()`](https://parade.method.computer/write-an-action#send-a-request).

## Production

The example keeps everything in memory, and forgets it when the process ends. Before you go live:

- **Save your swarms.** Use [`postgresStreams()`](https://parade.method.computer/postgres) instead of `memoryStreams()`. If you'd rather not use Postgres, [`ursulaStreams()`](https://parade.method.computer/ursula) works with an [Ursula](https://github.com/tonbo-io/ursula) server.
- **Save single actions.** With `createParade()`, use [`postgresStore()`](https://parade.method.computer/database).
- **Pass the key on.** `execute` gets an `idempotencyKey` in its second argument. Give it to the service you call, so that the service can ignore a repeated call.
- **Check every `unknown`.** An action gets this status when a crash or an error hides whether it happened. In a swarm, [`recover`](https://parade.method.computer/crashes) can look it up first.

## Documentation

Read the documentation at [parade.method.computer](https://parade.method.computer):

- [Quickstart](https://parade.method.computer/quickstart)
- [How it works](https://parade.method.computer/how-it-works)
- [Checklist](https://parade.method.computer/checklist) for going live
- [Actions API](https://parade.method.computer/actions-api) and [Swarms API](https://parade.method.computer/swarms-api)
- [Rust version](https://parade.method.computer/rust), which isn't published yet

To work on Parade itself, see the [development guide](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
