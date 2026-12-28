/** Events read from one stream, and the offset to continue reading from. */
export type StreamBatch = {
  readonly events: readonly unknown[];
  readonly offset: string;
};

/**
 * An append-only log service: many named streams, each with one order that
 * every reader sees. A swarm keeps all of its state here.
 *
 * - `append` creates the stream when it is missing and keeps the given events
 *   together. It may write the same events twice when a reply is lost, so
 *   every event a swarm writes carries an `op` that makes a repeat harmless.
 * - `read` returns everything after `offset` (or from the start), including
 *   every append that finished before the read began. A missing stream reads
 *   as empty.
 * - `follow` does the same and then keeps yielding new events until `signal`
 *   aborts. It must notice a dead connection and reconnect by itself.
 * - `writer` is optional and saves requests. Without it, a swarm calls
 *   `append` and then `read`.
 */
export type Streams = {
  append(stream: string, events: readonly unknown[]): Promise<void>;
  read(stream: string, offset?: string): Promise<StreamBatch>;
  follow(stream: string, signal: AbortSignal): AsyncIterable<StreamBatch>;
  writer?(stream: string): StreamWriter;
};

/**
 * Appends to one stream, and returns everything after `offset` (or from the
 * start) up to and including the new events.
 */
export type StreamWriter = (events: readonly unknown[], offset?: string) => Promise<StreamBatch>;

export function writerOf(streams: Streams, stream: string): StreamWriter {
  if (streams.writer !== undefined) return streams.writer(stream);
  return async (events, offset) => {
    await streams.append(stream, events);
    return streams.read(stream, offset);
  };
}
