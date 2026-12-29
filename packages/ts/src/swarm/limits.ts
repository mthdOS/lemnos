import { ParadeConfigurationError } from "../errors.ts";
import { validateInput, type StandardSchemaV1 } from "../schema.ts";
import type { AgentDefinition } from "./agent.ts";
import type { Limit } from "./protocol.ts";

export type Sizes = Readonly<
  Record<string, number | { readonly calls?: number; readonly perSecond?: number }>
>;

/** Lists the limits of a swarm in the order in which their places are taken. */
export function limitsOf(sizes: Sizes): readonly Limit[] {
  return Object.entries(sizes).map(([name, size]) => {
    // An object would move a name that is a number to the front.
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(name)) {
      throw new ParadeConfigurationError(
        `The name of the limit "${name}" must be a letter, and then at most 99 letters, digits, - or _.`,
      );
    }
    const { calls, perSecond } = typeof size === "number" ? {} : size;
    const count = typeof size === "number" ? size : calls;
    if (count === undefined && perSecond === undefined) {
      throw new ParadeConfigurationError(`The limit "${name}" must have calls or perSecond.`);
    }
    if (count !== undefined && !(Number.isSafeInteger(count) && count > 0)) {
      throw new ParadeConfigurationError(
        `The limit "${name}" must be a whole number greater than 0.`,
      );
    }
    if (perSecond !== undefined && !(Number.isFinite(perSecond) && perSecond > 0)) {
      throw new ParadeConfigurationError(
        `The limit "${name}" must have a perSecond greater than 0.`,
      );
    }
    return {
      name,
      ...(count !== undefined && { [typeof size === "number" ? "tasks" : "calls"]: count }),
      ...(perSecond !== undefined && { perSecond }),
    };
  });
}

/** New sizes for some of a swarm's limits. What a limit is for cannot change. */
export function changedLimits(sizes: Sizes, limits: readonly Limit[]): readonly Limit[] {
  const changed = limitsOf(sizes);
  for (const { name, tasks } of changed) {
    const own = limits.find((limit) => limit.name === name);
    if (own === undefined) {
      throw new ParadeConfigurationError(`createSwarm() was given no limit "${name}" to change.`);
    }
    if ((own.tasks === undefined) !== (tasks === undefined)) {
      const use = own.tasks === undefined ? "calls" : "tasks";
      throw new ParadeConfigurationError(`The limit "${name}" is for ${use}, and must stay so.`);
    }
  }
  return changed;
}

/** The places that a new task must have before it starts. `input` is the JSON it will get. */
export async function placesFor(
  agent: AgentDefinition<StandardSchemaV1, unknown>,
  input: unknown,
  limits: readonly Limit[],
): Promise<readonly string[]> {
  if (agent.needs === undefined) return [];
  let valid: unknown;
  try {
    valid = await validateInput(agent.input, input);
  } catch {
    // The task itself fails with the reason, and holds nobody up.
    return [];
  }
  return checkedPlaces(`Agent "${agent.name}"`, agent.needs(valid), limits, "tasks");
}

/** Refuses places that nobody could ever get, or that are not meant for this. */
export function checkedPlaces(
  who: string,
  needs: readonly string[],
  limits: readonly Limit[],
  use: "tasks" | "calls",
): readonly string[] {
  const places = [...new Set(needs)];
  for (const place of places) {
    const name = String(place).split(":", 1)[0];
    const limit = limits.find((one) => one.name === name);
    if (limit === undefined) {
      throw new ParadeConfigurationError(
        `${who} needs "${place}", but createSwarm() was given no limit "${name}".`,
      );
    }
    // A step that waits keeps its worker busy, and a task with the place might need that worker.
    if ((limit.tasks === undefined) === (use === "tasks")) {
      const [actual, right] = use === "tasks" ? ["calls", "a step"] : ["tasks", "an agent"];
      throw new ParadeConfigurationError(
        `${who} needs "${place}", but the limit "${name}" is for ${actual}. Only ${right} can need it.`,
      );
    }
  }
  return places;
}
