import type { Streams } from "./streams.ts";

/** Keeps one request far below the server's limit when results are large. */
const MAX_BATCH_CHARACTERS = 4_000_000;

type Waiting = {
  readonly characters: number;
  readonly events: readonly unknown[];
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};

/**
 * Sends one append at a time per stream. Whatever this process wants to write
 * while that append is in flight goes together in the next one, so many
 * workers cost the server about as much as one.
 */
export function joinAppends(streams: Streams): Streams["append"] {
  const queues = new Map<string, Waiting[]>();

  const drain = async (stream: string, queue: Waiting[]) => {
    while (queue.length > 0) {
      let characters = 0;
      const end = queue.findIndex((waiting) => {
        characters += waiting.characters;
        return characters > MAX_BATCH_CHARACTERS;
      });
      // The first one always goes, even when it is too large on its own.
      const batch = queue.splice(0, end === -1 ? queue.length : Math.max(1, end));
      try {
        await streams.append(
          stream,
          batch.flatMap((waiting) => waiting.events),
        );
        for (const waiting of batch) waiting.resolve();
      } catch (error) {
        for (const waiting of batch) waiting.reject(error);
      }
    }
    queues.delete(stream);
  };

  return (stream, events) =>
    new Promise((resolve, reject) => {
      // Throws here for a value that is not JSON, so it cannot fail the others.
      const characters = JSON.stringify(events).length;
      const queue = queues.get(stream);
      const waiting = { characters, events, resolve, reject };
      if (queue !== undefined) {
        queue.push(waiting);
        return;
      }
      const started = [waiting];
      queues.set(stream, started);
      void drain(stream, started);
    });
}
