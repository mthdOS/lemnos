import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, capability, createSwarm } from "@mthd/parade";
import { z } from "zod";
import { probe, rewrite } from "./http.mjs";

const service = z.enum(["storefront", "orders", "downloads"]);
const spec = z.object({ service, route: z.string(), paths: z.array(z.string()) });

export function migration(streams, folder, interrupt = false) {
  const stage = capability({
    name: "routes.stage",
    input: z.object({ service, route: z.string() }),
    authorize: ({ principalId }) => principalId === "platform",
    // The folder belongs to one run. Repeating the write produces the same file.
    recover: "repeat",
    execute: (candidate) => {
      writeFileSync(join(folder, candidate.service + ".json"), JSON.stringify(candidate));
    },
  });

  const check = agent({
    name: "check",
    input: spec,
    run: async (app, task) => {
      const before = await task.step("baseline", () => measure(4, app, app.route));
      let route = rewrite(app.route);
      const changes = [];
      for (let attempt = 1; attempt <= 2; attempt++) {
        const after = await task.step(`candidate-${attempt}`, () => measure(5, app, route), {
          needs: ["ci"],
        });
        const i = before.findIndex((value, index) => value !== after[index]);
        if (i === -1) {
          const result = await task.act(stage, { service: app.service, route });
          if (result.status !== "succeeded") throw result.error;
          return { route, changes };
        }
        changes.push(`GET ${app.paths[i]}: ${before[i]} -> ${after[i]}`);
        if (route !== "/*splat" || app.paths[i] !== "/") break;
        route = "/{*splat}";
      }
      return { route: null, changes };
    },
  });

  async function measure(version, app, route) {
    appendFileSync(join(folder, "events"), `${app.service} v${version}\n`);
    const responses = await probe(version, app, route);
    // Lose the response after the HTTP requests but before the step saves it.
    if (interrupt && version === 5) process.kill(process.pid, "SIGKILL");
    return responses;
  }

  const lead = agent({
    name: "lead",
    input: z.array(spec),
    run: (apps, task) => task.delegate(check, apps),
  });
  const swarm = createSwarm({
    agents: [lead, check],
    streams,
    limits: { ci: { calls: 2 } },
  });
  return { lead, swarm };
}
