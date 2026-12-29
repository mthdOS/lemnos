import { createSwarm } from "../../src/index.ts";
import { crashAgents, LIMITS } from "./agents.ts";
import { openStreams } from "./streams.ts";

const [url, space, serviceUrl] = process.argv.slice(2);
const { lead, writer, approve } = crashAgents(serviceUrl!);
createSwarm({
  streams: openStreams(url!, space!),
  agents: [lead, writer],
  limits: LIMITS,
  approve,
}).work({ concurrency: 20, silentAfterMs: 1_500, stepTimeoutMs: 15_000 });
