import { ParadeConfigurationError } from "../errors.ts";
import { validateInput, type StandardSchemaV1 } from "../schema.ts";
import type { AgentDefinition } from "./agent.ts";
import type { Limit } from "./protocol.ts";

/** Lists the limits of a swarm in the order in which tasks take their places. */
export function limitsOf(sizes: Readonly<Record<string, number>>): readonly Limit[] {
  return Object.entries(sizes).map(([name, places]) => {
    // An object would move a name that is a number to the front.
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(name)) {
      throw new ParadeConfigurationError(
        `The name of the limit "${name}" must be a letter, and then at most 99 letters, digits, - or _.`,
      );
    }
    if (!(Number.isSafeInteger(places) && places > 0)) {
      throw new ParadeConfigurationError(
        `The limit "${name}" must be a whole number greater than 0.`,
      );
    }
    return { name, places };
  });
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
  const places = [...new Set(agent.needs(valid))];
  for (const place of places) {
    const name = String(place).split(":", 1)[0];
    if (!limits.some((limit) => limit.name === name)) {
      throw new ParadeConfigurationError(
        `Agent "${agent.name}" needs "${place}", but createSwarm() was given no limit "${name}".`,
      );
    }
  }
  return places;
}
