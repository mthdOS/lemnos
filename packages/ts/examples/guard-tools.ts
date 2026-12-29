/**
 * Problem: a chat assistant can call your tools, and one of them deletes databases.
 *
 * The rules sit with the tool, so the model cannot talk its way around them. Every call ends in
 * one of a few clear ways, and the same call sent twice runs once.
 *
 *   node examples/guard-tools.ts
 *
 * Prints:
 *   ana deletes staging: succeeded
 *   the same call again: succeeded
 *   ana deletes production: rejected
 *   bob deletes staging: denied
 *   ana deletes a missing one: failed
 *   the connection breaks: unknown
 *   databases deleted: staging
 */
import { z } from "zod";
import { capability, createParade, knownFailure, memoryStore } from "../src/index.ts";

const deleted: string[] = [];

const deleteDatabase = capability({
  name: "databases.delete",
  input: z.object({ database: z.string() }),
  authorize: ({ principalId }) => principalId === "ana",
  approval: ({ input }) => input.database === "production",
  execute: ({ database }) => {
    // The host refused, so nothing happened, and the call has failed.
    if (database === "missing") throw knownFailure(new Error("There is no such database."));
    // Nobody can tell what happened, so the call is unknown and must not simply be sent again.
    if (database === "slow") throw new Error("The connection was closed.");
    deleted.push(database);
  },
});

const parade = createParade({
  store: memoryStore(), // postgresStore() remembers calls after a restart.
  approve: () => ({ approved: false }), // Ask a person here. This one says no.
});

// The model chooses the input. Your app sets the user and the key, never the model.
async function callTool(label: string, principalId: string, toolCallId: string, database: string) {
  const outcome = await parade.execute(deleteDatabase, {
    principalId,
    idempotencyKey: toolCallId,
    input: { database },
  });
  console.log(`${label}: ${outcome.status}`);
}

await callTool("ana deletes staging", "ana", "call-1", "staging");
await callTool("the same call again", "ana", "call-1", "staging");
await callTool("ana deletes production", "ana", "call-2", "production");
await callTool("bob deletes staging", "bob", "call-3", "staging");
await callTool("ana deletes a missing one", "ana", "call-4", "missing");
await callTool("the connection breaks", "ana", "call-5", "slow");
console.log(`databases deleted: ${deleted.join(", ")}`);
