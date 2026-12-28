import type { StreamBatch, Streams } from "./streams.ts";

/**
 * Streams held in this process's memory, for development and tests. Workers
 * in other processes cannot see them, and a restart loses them.
 */
export function memoryStreams(): Streams {
  const logs = new Map<string, unknown[]>();
  const waiting = new Set<() => void>();

  const readAfter = (stream: string, offset = "0"): StreamBatch => {
    const log = logs.get(stream) ?? [];
    // Copies keep a reader from changing the log, as a real server would.
    return { events: structuredClone(log.slice(Number(offset))), offset: String(log.length) };
  };

  return {
    async append(stream, events) {
      const log = logs.get(stream) ?? [];
      // A JSON round trip drops what a real server could not store either.
      log.push(...(JSON.parse(JSON.stringify(events)) as unknown[]));
      logs.set(stream, log);
      for (const wake of waiting) wake();
    },

    async read(stream, offset) {
      return readAfter(stream, offset);
    },

    async *follow(stream, signal) {
      let offset: string | undefined;
      while (!signal.aborted) {
        const batch = readAfter(stream, offset);
        if (batch.offset !== offset) {
          offset = batch.offset;
          yield batch;
          continue;
        }
        await new Promise<void>((resolve) => {
          const wake = () => {
            waiting.delete(wake);
            signal.removeEventListener("abort", wake);
            resolve();
          };
          waiting.add(wake);
          signal.addEventListener("abort", wake);
        });
      }
    },
  };
}
