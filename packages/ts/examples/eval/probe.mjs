// Transport check only. Never use these placeholder verdicts for a release decision.
import { appendFileSync } from "node:fs";

export async function solve(input, key) {
  record("solve", key);
  return JSON.stringify(input);
}

export async function grade(input, patch, key) {
  record("grade", key);
  if (patch !== JSON.stringify(input)) throw new Error("Wrong trial artifact");
  return true;
}

function record(step, key) {
  if (process.env.EVAL_LOG) appendFileSync(process.env.EVAL_LOG, `${process.pid} ${step} ${key}\n`);
}
