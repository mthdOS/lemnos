<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade. Build durable agent swarms. Four servers around one shared store of saved steps. One server has crashed and its connection is broken. Another continues its task from the steps in the store.">
</picture>

**A TypeScript framework for running agent swarms.**

You write each agent as a function. Parade runs them on your own compute and saves the result of every step, such as a call to the model. If a server crashes, another continues from the saved state.

Agents can also call your own functions. Before each call, Parade checks your rules: whether the current user is allowed to do this, and whether a person has to approve it first.

## Install

You need Node.js 22 or newer, and [Bun](https://bun.sh) to install the packages.

```bash
bun add @mthd/parade zod
```

## Usage

Here a lead agent gives each support ticket to a clerk, and the clerks may send refunds. Save this as `refunds.mjs`:

```js
import { agent, capability, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

// An action is one of your functions, plus the rules for calling it.
const refundPayment = capability({
  name: "payments.refund",
  input: z.object({ paymentId: z.string(), amount: z.number().positive() }),
  authorize: ({ principalId }) => principalId === "support_bot",
  approval: ({ input }) => input.amount > 100, // Larger refunds need a person's approval.
  execute: ({ paymentId, amount }) => {
    console.log(`Refunding $${amount} for ${paymentId}`); // Call your payment provider here.
  },
});

const ticket = z.object({ paymentId: z.string(), message: z.string() });

const clerk = agent({
  name: "clerk",
  input: ticket,
  run: async ({ paymentId, message }, task) => {
    // step() saves its result, but can run again after a crash. Call your language model here.
    const amount = await task.step("decide", () => (message.includes("broken") ? 20 : 0));
    if (amount === 0) return "no refund";

    const outcome = await task.act(refundPayment, { paymentId, amount });
    return outcome.status;
  },
});

const lead = agent({
  name: "lead",
  input: z.array(ticket),
  run: (tickets, task) => task.delegate(clerk, tickets),
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, clerk] });
const worker = swarm.work();

const run = await swarm.start(lead, {
  runId: "tickets-monday",
  principalId: "support_bot",
  budget: 100, // step(), act() and each ticket cost 1.
  input: [
    { paymentId: "pay_1", message: "It arrived broken" },
    { paymentId: "pay_2", message: "Thanks, all good!" },
  ],
});

const { result } = await run.outcome();
console.log(result.map((answer) => answer.result));
await worker.stop();
```

Run it with `node refunds.mjs`:

```text
Refunding $20 for pay_1
[ 'succeeded', 'no refund' ]
```

To run an action from your own code, without a swarm, use [`createParade()`](https://parade.method.computer/write-an-action#send-a-request).

## Production

The example keeps everything in memory, and forgets it when the process ends. Before you go live:

- **Save your swarms.** Use [`ursulaStreams()`](https://parade.method.computer/ursula) instead of `memoryStreams()`, with an [Ursula](https://github.com/tonbo-io/ursula) server that keeps its data on disk and that only your own servers can reach.
- **Save single actions.** With `createParade()`, use [`postgresStore()`](https://parade.method.computer/database).
- **Pass the key on.** `execute` gets an `idempotencyKey` in its second argument. Give it to your payment or email provider, so that the provider can ignore a repeated call.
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
