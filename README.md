# Parade

**A TypeScript framework for running agent swarms.**

An agent is a function you write that uses a language model to do a task. A swarm is many agents working on one job. A lead agent splits the job into tasks, and the others work on them at the same time, on one server or many.

Parade hands out the tasks and saves the result of every step, such as a call to the model. If a server crashes, another one continues from the last saved step.

You also give agents the functions they may call. Before each call, Parade checks your rules: whether the current user is allowed to do this, and whether a person has to approve it first. If a crash leaves it unclear whether a call went through, Parade doesn't call again. It marks the call as `unknown`, so that someone can check.

## What you can build

- **Customer support, with one agent per ticket.** Small refunds go out right away, and large ones wait for a manager.
- **A code migration, with one agent per file.** A restart halfway through loses none of the finished files.
- **Research, with one agent per source.** The lead agent turns their notes into one report.

You choose the language model and call it yourself. Parade doesn't include one, and it has no hosted service.

## Try it

> **Not on npm yet.** The install command below works once the first version is published.

You need Node.js 22 or newer.

```bash
npm install @mthd/parade zod
```

### 1. Make an action safe

An action is one of your functions, plus the rules for calling it. This one is a pretend refund, so no money moves. You can use this part on its own, without a swarm. Save it as `refund.mjs`:

```js
import { capability, createParade, memoryStore } from "@mthd/parade";
import { z } from "zod";

// 1. Describe the action and its rules.
const refundPayment = capability({
  name: "payments.refund",
  input: z.object({ paymentId: z.string(), amount: z.number().positive() }),

  // Who may do this?
  authorize: ({ principalId }) => principalId.startsWith("support_"),

  // When does a person have to say yes first?
  approval: ({ input }) => input.amount > 100,

  // What the action does. Call your payment provider here.
  execute: async ({ paymentId, amount }) => {
    console.log(`  (sending back $${amount})`);
    return { refundId: `refund_${paymentId}` };
  },
});

// 2. Set up Parade.
const parade = createParade({
  store: memoryStore(),
  approve: async () => ({ approved: false }), // Ask a person here. This one always says no.
});

// 3. Send it requests, as an agent would.
async function refund(principalId, idempotencyKey, input) {
  const outcome = await parade.execute(refundPayment, { principalId, idempotencyKey, input });
  console.log(`${idempotencyKey}: ${outcome.status}`);
}

await refund("support_ana", "request-1", { paymentId: "pay_1", amount: 50 });
await refund("support_ana", "request-1", { paymentId: "pay_1", amount: 50 }); // the same request again
await refund("support_ana", "request-2", { paymentId: "pay_2", amount: 5000 }); // too large
await refund("visitor_bob", "request-3", { paymentId: "pay_3", amount: 50 }); // not allowed
```

Run it with `node refund.mjs`:

```text
  (sending back $50)
request-1: succeeded
request-1: succeeded
request-2: rejected
request-3: denied
```

There were four requests, but the refund ran once. The repeated request got the first answer back.

Two names to know:

- **`principalId`** is who the request is for. Take it from your own login, never from the agent.
- **`idempotencyKey`** is how Parade knows that two requests are the same one. Build it from what is being done, such as `refund-order-123`. Don't let the agent make it up: with a new key each time, a repeat looks like a new request.

### What you get back

| Status | What happened | What to do |
| --- | --- | --- |
| `succeeded` | Your function ran. | Use `outcome.result`. |
| `denied` | `authorize` said no. Nothing ran. | Tell the caller. |
| `rejected` | It needed approval and didn't get it. Nothing ran. | Tell the caller. |
| `cancelled` | It was cancelled before it started. Nothing ran. | To try again, use a new key. |
| `failed` | It is certain that this request did not go through. | Read `outcome.error`. |
| `unknown` | It started, but may or may not have finished. | **Check first.** Only then try again, with a new key. |

If your function throws an error, you get `unknown`, because the money may already have left. If you are sure that nothing happened, throw `knownFailure(error)` and you get `failed`.

If the input has the wrong shape, `execute()` throws an `InvalidInputError` and nothing runs.

### 2. Give it to a swarm

Here a lead agent gives each support ticket to its own clerk, and the clerks use the refund from step 1. Add this to the end of `refund.mjs`:

```js
import { agent, createSwarm, memoryStreams } from "@mthd/parade";

// Handles one support ticket.
const clerk = agent({
  name: "clerk",
  input: z.object({ paymentId: z.string(), message: z.string() }),
  run: async ({ paymentId, message }, task) => {
    // step() saves its result. Do anything that can vary, like calling a language model, inside one.
    const amount = await task.step("decide", () => (message.includes("broken") ? 20 : 0));
    if (amount === 0) return "no refund";

    // act() runs an action with all of its rules.
    const outcome = await task.act(refundPayment, { paymentId, amount });
    return outcome.status;
  },
});

// Gives each ticket to its own clerk.
const lead = agent({
  name: "lead",
  input: z.object({ tickets: z.array(z.object({ paymentId: z.string(), message: z.string() })) }),
  run: ({ tickets }, task) => task.delegate(clerk, tickets),
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, clerk] });
const worker = swarm.work({ concurrency: 20 }); // up to 20 tasks at once

const run = await swarm.start(lead, {
  runId: "tickets-monday",
  principalId: "support_bot",
  budget: 100, // stop after 100 steps, so a run can't go on forever
  input: {
    tickets: [
      { paymentId: "pay_8", message: "It arrived broken" },
      { paymentId: "pay_9", message: "Thanks, all good!" },
    ],
  },
});

const { result } = await run.outcome();
console.log(result.map((ticket) => ticket.result));
await worker.stop();
```

It adds two lines to the output:

```text
  (sending back $20)
[ 'succeeded', 'no refund' ]
```

A swarm can also wait days for a person's approval without holding up other work. See [approval in a swarm](https://github.com/mthdOS/parade/blob/main/docs/api.md#approval-in-a-swarm).

## Before you go live

The examples keep everything in memory, so **a restart forgets every request, and a repeated one would run again**. Change these first:

1. **Save requests in your database.** Replace `memoryStore()` with a store you write. It has two functions, `claim` and `record`. Parade doesn't include a database store yet. See [execution store](https://github.com/mthdOS/parade/blob/main/docs/api.md#execution-store).
2. **Save swarms on a server.** Replace `memoryStreams()` with `ursulaStreams({ url, bucket })`. It needs an [Ursula](https://github.com/tonbo-io/ursula) server that is set to keep its data on disk, which is not its default, and that only your own servers can reach. See [streams](https://github.com/mthdOS/parade/blob/main/docs/api.md#streams).
3. **Pass the key on.** Give `context.idempotencyKey`, from the second argument of your `execute` function, to your payment or email provider if it accepts one. Then the provider also ignores repeats.
4. **Ask a person.** Connect `approve` to your chat or admin page. Give it to `createSwarm()` too, or swarms reject every action that needs approval.
5. **Handle `unknown`.** Decide who checks these, and how. In a swarm, also set [`recover`](https://github.com/mthdOS/parade/blob/main/docs/api.md#recovery-of-an-action) on each action, so that it can be checked or repeated after a crash.

You only need steps 1 or 2 for the part you use: `createParade()` uses the store, and swarms use the server.

## Learn more

- [API reference](https://github.com/mthdOS/parade/blob/main/docs/api.md): every function and option
- [What Parade does and doesn't do](https://github.com/mthdOS/parade/blob/main/docs/product.md)
- [Rust version](https://github.com/mthdOS/parade/blob/main/docs/api.md#rust): follows the same rules and can share a swarm with TypeScript, not published yet
- [Working on Parade itself](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md)

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
