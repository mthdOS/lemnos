/**
 * Problem: the payment provider takes your request, and the reply never arrives. Paying again may
 * pay twice, and giving up may leave an invoice unpaid.
 *
 * The action says how to find out. If the provider knows the payment, the agent carries on as if
 * the reply had come. If nobody can tell, the payment is listed for a person, and never repeated.
 *
 *   node examples/pay-invoices.ts
 *
 * The provider pays the first two but loses the second reply, declines the card for the third, and
 * does not know the fourth.
 *
 * Prints:
 *   invoice-1: succeeded
 *   invoice-2: succeeded
 *   invoice-3: failed
 *   invoice-4: unknown
 *   payments at the provider: invoice-1, invoice-2
 *   payments for a person to check: 1
 */
import { z } from "zod";
import { agent, capability, createSwarm, knownFailure, memoryStreams } from "../src/index.ts";

// Stands in for a payment provider, which remembers the key of each payment.
const paid = new Map<string, string>();
const provider = {
  pay(invoice: string, key: string) {
    if (invoice === "invoice-3") throw knownFailure(new Error("The card was declined."));
    if (invoice !== "invoice-4") paid.set(key, invoice);
    if (invoice !== "invoice-1") throw new Error("The connection was closed.");
    return { invoice };
  },
  find: (key: string) => (paid.has(key) ? { invoice: paid.get(key)! } : undefined),
};

const payInvoice = capability({
  name: "invoices.pay",
  input: z.object({ invoice: z.string() }),
  authorize: ({ principalId }) => principalId === "accounting",
  // The key belongs to this one payment, and stays the same after a crash.
  execute: ({ invoice }, { idempotencyKey }) => provider.pay(invoice, idempotencyKey),
  recover: (_input, { idempotencyKey }) => {
    const payment = provider.find(idempotencyKey);
    return payment && { result: payment };
  },
});

const accountant = agent({
  name: "accountant",
  input: z.object({ invoice: z.string() }),
  run: async ({ invoice }, task) => {
    const outcome = await task.act(payInvoice, { invoice });
    return `${invoice}: ${outcome.status}`;
  },
});

const lead = agent({
  name: "lead",
  input: z.object({ invoices: z.array(z.string()) }),
  run: async ({ invoices }, task) => {
    const payments = await task.delegate(
      accountant,
      invoices.map((invoice) => ({ invoice })),
    );
    return payments.map((one) => (one.status === "succeeded" ? one.result : one.error.message));
  },
});

const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, accountant] });
const worker = swarm.work();
const run = await swarm.start(lead, {
  runId: "invoices-may",
  principalId: "accounting",
  budget: 50,
  input: {
    invoices: ["invoice-1", "invoice-2", "invoice-3", "invoice-4"],
  },
});
const outcome = await run.outcome();
if (outcome.status === "failed") throw outcome.error;
console.log(outcome.result.join("\n"));
console.log(`payments at the provider: ${[...paid.values()].sort().join(", ")}`);
console.log(`payments for a person to check: ${outcome.unknownActions.length}`);
await worker.stop();
