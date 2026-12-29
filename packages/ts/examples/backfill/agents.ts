import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, capability } from "@mthd/parade";
import { z } from "zod";

/**
 * Copies orders into a new format, one partition at a time. `folder` stands in for the old table
 * and the new one. `log.txt` in it counts what ran, whichever process ran it.
 */
const SIZE = 3;
export type Order = { id: number; amount: string };
const converted = z.array(z.object({ id: z.number(), cents: z.number() }));

export function backfillAgents(folder: string, killDuring?: string) {
  const file = (name: string) => join(folder, name);
  const orders = () => JSON.parse(readFileSync(file("orders.json"), "utf8")) as Order[];
  let partitionsSeen = 0;
  /** Notes that a piece of work ran, and kills this process at the chosen moment. */
  const ran = (work: string) => {
    appendFileSync(file("log.txt"), `${work}\n`);
    if (work === "read") partitionsSeen += 1;
    if (work === killDuring && partitionsSeen === 2) process.kill(process.pid, "SIGKILL");
  };

  const writePartition = capability({
    name: "partitions.write",
    input: z.object({ partition: z.number(), rows: converted }),
    authorize: ({ principalId }) => principalId === "backfill",
    execute: ({ partition, rows }) => {
      writeFileSync(file(`cents-${partition}.json`), JSON.stringify(rows));
      ran("write");
    },
    // Writing the same rows to the same place again changes nothing, so a repeat is safe.
    recover: "repeat",
  });

  const converter = agent({
    name: "converter",
    input: z.object({ partition: z.number() }),
    run: async ({ partition }, task) => {
      const rows = await task.step("read", () => {
        ran("read");
        return orders().slice(partition * SIZE, (partition + 1) * SIZE);
      });
      const cents = await task.step("convert", () => {
        ran("convert");
        return rows.map(({ id, amount }) => ({ id, cents: Math.round(Number(amount) * 100) }));
      });
      const written = await task.act(writePartition, { partition, rows: cents });
      if (written.status !== "succeeded") throw written.error;
    },
  });

  const lead = agent({
    name: "lead",
    input: z.object({}),
    run: async (_, task) => {
      const partitions = await task.step("plan", () => {
        ran("plan");
        return Math.ceil(orders().length / SIZE);
      });
      const done = await task.delegate(
        converter,
        Array.from({ length: partitions }, (_, partition) => ({ partition })),
      );
      const failed = done.filter((one) => one.status === "failed").length;
      if (failed > 0) throw new Error(`${failed} partitions are missing.`);
      return partitions;
    },
  });
  return { lead, converter };
}
