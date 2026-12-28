// Starts one action and never finishes it. The test kills this process while it waits.
import { appendFileSync } from "node:fs";
import { Pool } from "pg";
import { capability, createParade, postgresStore } from "../../src/index.ts";

const [connectionString, schema, log] = process.argv.slice(2);
const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
const action = capability({
  name: "email.send",
  input: { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } },
  authorize: () => true,
  execute: async () => {
    appendFileSync(log, "sent\n");
    process.send("started");
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  },
});
await createParade({ store: postgresStore({ pool }) }).execute(action, {
  input: {},
  principalId: "user_1",
  idempotencyKey: "email_1",
});
