import { createSwarm, ursulaStreams } from "../src/index.ts";
import { crashAgents } from "./crash-agents.ts";

const [url, bucket, serviceUrl] = process.argv.slice(2);
const { lead, writer } = crashAgents(serviceUrl!);
createSwarm({
  streams: ursulaStreams({ url: url!, bucket: bucket! }),
  agents: [lead, writer],
}).work({ concurrency: 20, silentAfterMs: 1_500, stepTimeoutMs: 15_000 });
