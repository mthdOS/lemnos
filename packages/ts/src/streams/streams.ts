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
 */
export type Streams = {
  append(stream: string, events: readonly unknown[]): Promise<void>;
  read(stream: string, offset?: string): Promise<StreamBatch>;
  follow(stream: string, signal: AbortSignal): AsyncIterable<StreamBatch>;
};
