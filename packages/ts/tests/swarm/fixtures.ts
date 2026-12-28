import type { StandardSchemaV1 } from "../../src/schema.ts";
import type { Streams, StreamWriter } from "../../src/streams/streams.ts";

/** Accepts any object, so a test can use whatever input it needs. */
export function anyObject<T extends object>(): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        typeof value === "object" && value !== null
          ? { value: value as T }
          : { issues: [{ message: "expected an object" }] },
      types: undefined as unknown as { input: T; output: T },
    },
  };
}

/**
 * The same streams, as seen by a machine that can lose power. After `kill()`
 * nothing it writes arrives and nothing it waits for returns.
 */
export function machineOn(streams: Streams): { streams: Streams; kill: () => void } {
  let dead = false;
  const never = new Promise<never>(() => {});
  const alive = async <T>(call: () => Promise<T>): Promise<T> => {
    if (dead) return await never;
    const result = await call();
    return dead ? await never : result;
  };
  return {
    kill: () => (dead = true),
    streams: {
      append: (stream, events) => alive(() => streams.append(stream, events)),
      read: (stream, offset) => alive(() => streams.read(stream, offset)),
      async *follow(stream, signal) {
        for await (const batch of streams.follow(stream, signal)) {
          if (dead) await never;
          yield batch;
        }
      },
      ...(streams.writer && {
        writer: (stream: string): StreamWriter => {
          const write = streams.writer!(stream);
          return (events, offset) => alive(() => write(events, offset));
        },
      }),
    },
  };
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
