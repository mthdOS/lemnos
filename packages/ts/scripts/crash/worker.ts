import { createSwarm, ursulaStreams } from "../../src/index.ts";
import { crashAgents } from "./agents.ts";

const [url, bucket, serviceUrl] = process.argv.slice(2);
const { lead, writer, approve } = crashAgents(serviceUrl!);
createSwarm({
  streams: ursulaStreams({ url: url!, bucket: bucket! }),
  agents: [lead, writer],
  approve,
}).work({ concurrency: 20, silentAfterMs: 1_500, stepTimeoutMs: 15_000 });
