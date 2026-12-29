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

Here a library may only be published if it breaks none of the packages that use it. A lead agent gives each package to a checker, and decides once all of them have answered. Save this as `release.mjs`:

```js
import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// An action is one of your functions, plus the rules for calling it.
const publish = capability({
  name: "packages.publish",
  input: z.object({ version: z.string() }),
  authorize: ({ principalId }) => principalId === "release_bot",
  approval: ({ input }) => input.version.endsWith(".0.0"), // A person approves major versions.
  execute: ({ version }) => {
    console.log(`Publishing ${version}`); // Call your registry here.
  },
});

// Checks one package that uses the library, and returns the problem or null.
const checker = agent({
  name: "checker",
  input: z.object({ name: z.string(), code: z.string() }),
  // step() saves its result, but can run again after a crash. Run your tests or ask a model here.
  run: ({ name, code }, task) =>
    task.step("test", () => (code.includes("parse(") ? `${name} still uses parse()` : null)),
});

// Waits for every check, and publishes only if none found a problem.
const lead = agent({
  name: "lead",
  input: z.object({ version: z.string(), packages: z.record(z.string(), z.string()) }),
  run: async ({ version, packages }, task) => {
    const checks = await task.delegate(
      checker,
      Object.entries(packages).map(([name, code]) => ({ name, code })),
    );
    const problems = checks
      .map((check) => (check.status === "failed" ? check.error.message : check.result))
      .filter((problem) => problem !== null);
    if (problems.length > 0) return problems;
    return (await task.act(publish, { version })).status;
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, checker] });
const worker = swarm.work();

async function release(version, packages) {
  const run = await swarm.start(lead, {
    runId: `release-${version.replaceAll(".", "-")}`,
    principalId: "release_bot",
    budget: 20, // Each step, action and delegated task costs 1.
    input: { version, packages },
  });
  console.log(version, (await run.outcome()).result);
}

await release("2.1.0", { api: "dates.fromISO(text)", web: "dates.parse(text)" });
await release("2.1.1", { api: "dates.fromISO(text)", web: "dates.fromISO(text)" });
await worker.stop();
```

Run it with `node release.mjs`:

```text
2.1.0 [ 'web still uses parse()' ]
Publishing 2.1.1
2.1.1 succeeded
```

The [examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) go further: a worker is killed halfway through a backfill, a rollout waits for a person, and a registry never replies.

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
