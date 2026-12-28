# Parade

Parade runs application actions, like refunding a payment or cancelling a booking, when an agent, automation, or API caller asks for them.

It checks the input, checks that the caller is allowed, asks for approval when needed, runs your function at most once per request, and tells you what happened. It can also run many agents at once across several machines, and carry on when one of them fails.

It is a TypeScript library with no dependencies. It runs inside your app, and needs a server only to share work between machines.

## Install

```bash
npm install @mthd/parade zod
```

Input validation works with any [Standard Schema](https://standardschema.dev) library, including Zod, Valibot, and ArkType.

## Usage

```ts
import { capability, createParade, memoryStore } from "@mthd/parade";
import { z } from "zod";

const refundPayment = capability({
  name: "payments.refund",
  input: z.object({
    paymentId: z.string().min(1),
    amount: z.number().positive(),
  }),
  authorize: ({ principalId }) => principalId.startsWith("user_"),
  execute: async ({ paymentId, amount }, context) => {
    // Call your payment provider here.
    return { refundId: `refund:${context.idempotencyKey}`, amount };
  },
});

const parade = createParade({ store: memoryStore() });

const outcome = await parade.execute(refundPayment, {
  input: { paymentId: "pay_123", amount: 50 },
  principalId: "user_123",
  idempotencyKey: "refund_pay_123_v1",
});

if (outcome.status === "succeeded") {
  console.log(outcome.result.refundId);
}
```

`memoryStore()` keeps records in memory for one process. Use it for development and tests. In production, pass a store that saves to a database (see [Stores](https://parade.method.computer/docs/concepts/stores)).

## Run many agents

`createSwarm()` runs agents in any number of processes. Each finished step is saved, so if a process dies, another one carries on from there.

```ts
import { agent, createSwarm, memoryStreams } from "@mthd/parade";
import { z } from "zod";

const reader = agent({
  name: "reader",
  input: z.object({ file: z.string() }),
  run: ({ file }, task) => task.step("summarize", () => summarize(file)),
});

const lead = agent({
  name: "lead",
  input: z.object({ files: z.array(z.string()) }),
  run: async ({ files }, task) => {
    const notes = await task.delegate(reader, files.map((file) => ({ file })));
    return await task.step("combine", () => combine(notes));
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, reader] });
swarm.work({ concurrency: 20 });

const run = await swarm.start(lead, {
  runId: "review-42",
  input: { files: ["a.md", "b.md"] },
  principalId: "user_123",
  budget: 100, // at most 100 steps for the whole run
});
const outcome = await run.outcome();
```

`summarize` and `combine` stand for your own model calls. To share work between processes, replace `memoryStreams()` with `ursulaStreams()`, which needs an [Ursula](https://github.com/tonbo-io/ursula) server.

Agents run actions with `task.act(refundPayment, input)`. If a process dies during an action, Parade does not repeat it unless the capability's `recover` says that this is safe.

## Results

`parade.execute()` resolves with a `status`:

| Status      | Meaning                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------- |
| `succeeded` | The action ran and returned a result.                                                         |
| `denied`    | `authorize` did not return `true`, or threw. The action did not run.                             |
| `rejected`  | Approval was required and not given. The action did not run.                                  |
| `failed`    | The request failed because a key was reused with different input, or you threw `knownFailure()`. |
| `cancelled` | The request was cancelled before the action started.                                          |
| `unknown`   | The action started, but Parade cannot tell whether it finished. Check before you retry.        |

Input that fails validation rejects `execute()` with an `InvalidInputError` instead.

## Retries

Calling `execute()` again with the same capability, `principalId`, `idempotencyKey`, and input returns the saved result without running the action again. Reusing the key with different input returns `failed`.

## When the action throws

If your function throws after it starts, Parade returns `unknown`, because the side effect may already have happened. If you know that nothing happened, throw `knownFailure(cause)` and Parade returns `failed`.

```ts
import { knownFailure } from "@mthd/parade";

try {
  return await provider.refund(input, {
    idempotencyKey: context.idempotencyKey,
    signal: context.signal,
  });
} catch (cause) {
  if (providerRejectedBeforeCommit(cause)) throw knownFailure(cause);
  throw cause;
}
```

Pass `context.idempotencyKey` to your provider when it supports one, so a retry cannot charge or refund twice.

## Documentation

- [Getting started](https://parade.method.computer/docs/getting-started)
- [Capabilities](https://parade.method.computer/docs/concepts/capability)
- [Outcomes](https://parade.method.computer/docs/concepts/outcomes)
- [Stores](https://parade.method.computer/docs/concepts/stores)
- [API reference](https://parade.method.computer/docs/reference/api)

To work on Parade itself, see [development](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE)
