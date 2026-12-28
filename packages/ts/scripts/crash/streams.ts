import { Pool } from "pg";
import { postgresStreams, ursulaStreams, type Streams } from "../../src/index.ts";

/** `space` is a bucket on an Ursula server, or a schema in Postgres. */
export function openStreams(url: string, space: string): Streams {
  return url.startsWith("postgres")
    ? postgresStreams({ pool: openPool(url, space) })
    : ursulaStreams({ url, bucket: space });
}

export function openPool(connectionString: string, schema: string): Pool {
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  // The server is killed on purpose, and Parade sends its queries again.
  pool.on("error", () => {});
  return pool;
}
