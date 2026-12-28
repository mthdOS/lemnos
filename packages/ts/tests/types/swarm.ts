import { expectTypeOf } from "vitest";
import * as v from "valibot";
import {
  agent,
  capability,
  createSwarm,
  memoryStreams,
  type ExecutionResult,
  type RunOutcome,
  type TaskOutcome,
} from "../../src/index.ts";

const send = capability({
  name: "mail.send",
  input: v.object({ to: v.string() }),
  authorize: () => true,
  execute: ({ to }) => ({ sentTo: to }),
  recover: async ({ to }) => ({ result: { sentTo: to } }),
});

// The schema turns text into a number: callers pass text, the agent gets a number.
const reader = agent({
  name: "reader",
  input: v.object({ page: v.pipe(v.string(), v.transform(Number)) }),
  run: ({ page }) => {
    expectTypeOf(page).toEqualTypeOf<number>();
    return page + 1;
  },
});

const lead = agent({
  name: "lead",
  input: v.object({ pages: v.array(v.string()) }),
  run: async ({ pages }, task) => {
    const read = await task.delegate(
      reader,
      pages.map((page) => ({ page })),
    );
    expectTypeOf(read).toEqualTypeOf<TaskOutcome<number>[]>();
    // @ts-expect-error the reader's caller passes text
    void task.delegate(reader, [{ page: 1 }]);
    const missing = {};
    // @ts-expect-error a value that lacks the page must not widen the input type
    void task.delegate(reader, [missing]);

    const sent = await task.act(send, { to: "a@example.com" });
    expectTypeOf(sent).toEqualTypeOf<ExecutionResult<{ sentTo: string }>>();

    const length = await task.step("count", async () => pages.length, { cost: 2 });
    expectTypeOf(length).toEqualTypeOf<number>();
    return { length };
  },
});

export async function typeTest(): Promise<void> {
  const swarm = createSwarm({ streams: memoryStreams(), agents: [lead, reader] });
  const request = { runId: "r", principalId: "u", budget: 1 };
  const run = await swarm.start(lead, { ...request, input: { pages: ["1"] } });
  const outcome = await run.outcome();
  expectTypeOf(outcome).toEqualTypeOf<RunOutcome<{ length: number }>>();
  // @ts-expect-error the lead expects pages
  await swarm.start(lead, { ...request, input: {} });
}
