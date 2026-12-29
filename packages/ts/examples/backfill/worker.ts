import { createSwarm } from "@mthd/parade";
import { backfillAgents } from "./agents.ts";
import { openStreams } from "./streams.ts";

/** One worker process. run.ts starts it with these arguments. */
const [url, space, folder, names, concurrency, killDuring] = process.argv.slice(2);
const { lead, converter } = backfillAgents(folder!, killDuring);
createSwarm({
  streams: openStreams(url!, space!),
  agents: [lead, converter].filter((agent) => names!.split(",").includes(agent.name)),
}).work({
  concurrency: Number(concurrency),
  // Others take over from a worker that is silent for this long. The default is 10 seconds.
  silentAfterMs: 6_000,
});
