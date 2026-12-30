import { postgresStreams } from "@mthd/parade";
import { openPool } from "../backfill/streams.ts";
import { migration } from "./agents.mjs";

const [schema, folder] = process.argv.slice(2);
const pool = openPool(process.env.PARADE_POSTGRES_URL, schema);
const { swarm } = migration(postgresStreams({ pool }), folder, true);
swarm.work({ concurrency: 1, silentAfterMs: 6000 });
