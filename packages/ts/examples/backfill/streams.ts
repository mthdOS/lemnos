import { Pool } from "pg";
import { postgresStreams, ursulaStreams, type Streams } from "@mthd/parade";

/** `space` is a schema in Postgres, or a bucket on an Ursula server. */
export function openStreams(url: string, space: string): Streams {
  return url.startsWith("postgres")
    ? postgresStreams({ pool: openPool(url, space) })
    : ursulaStreams({ url, bucket: space });
}

export const openPool = (connectionString: string, schema: string) =>
  new Pool({ connectionString, options: `-c search_path=${schema}` });

/** Parade creates a bucket by itself. In Postgres, you create the tables. */
export const TABLES = `
  create table parade_streams (
    name text primary key,
    length bigint not null
  ) with (fillfactor = 50);
  create table parade_events (
    stream text not null,
    position bigint not null,
    events text not null,
    primary key (stream, position)
  );`;
