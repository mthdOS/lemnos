import { ParadeConfigurationError } from "../errors.ts";
import type { StreamBatch, Streams } from "./streams.ts";

/** One request may take this long before it is dropped and sent again. */
export const REQUEST_TIMEOUT_MS = 4_000;
/** How long an unreachable server is retried before the call rejects. */
const GIVE_UP_MS = 60_000;
/** How long a live connection may stay quiet before its position is checked. */
const QUIET_MS = 2_000;

export type UrsulaOptions = {
  /** The server's address, for example `http://127.0.0.1:4437`. */
  readonly url: string;
  /** The bucket that holds this application's streams. Created when missing. */
  readonly bucket: string;
  /** Sent with every request, for example to a proxy that checks a login. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Streams on an Ursula server (https://github.com/tonbo-io/ursula). */
export function ursulaStreams(options: UrsulaOptions): Streams {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(options.bucket)) {
    throw new ParadeConfigurationError(
      "ursulaStreams() bucket must be 4 to 64 letters, digits, - or _.",
    );
  }
  const bucket = `${options.url.replace(/\/+$/, "")}/${options.bucket}`;
  const headers = { ...options.headers, "content-type": "application/json" };
  const urlOf = (stream: string) => `${bucket}/${encodeURIComponent(stream)}`;

  /** Sends until the server gives a real answer, or `GIVE_UP_MS` has passed. */
  const send = async (method: string, url: string, body?: string): Promise<Response> => {
    const giveUpAt = Date.now() + GIVE_UP_MS;
    for (let attempt = 1; ; attempt += 1) {
      let problem: unknown;
      try {
        const response = await fetch(url, {
          method,
          headers,
          // Without a limit, a request caught by a server restart can wait forever.
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(body === undefined ? {} : { body }),
        });
        // Read the body under the same time limit, so a stalled one is retried too.
        const text = await response.text();
        const busy = response.status >= 500 || response.status === 429 || response.status === 408;
        if (!busy) {
          return new Response(response.status === 204 ? null : text, response);
        }
        problem = new Error(`Ursula answered ${response.status}: ${text.slice(0, 200)}`);
      } catch (error) {
        problem = error;
      }
      if (Date.now() > giveUpAt) {
        throw new Error(`Ursula did not answer ${method} ${url} for ${GIVE_UP_MS / 1000} s.`, {
          cause: problem,
        });
      }
      await delay(Math.min(500, 20 * attempt));
    }
  };

  const expectOk = async (response: Response, action: string): Promise<Response> => {
    if (response.ok) return response;
    const text = (await response.text()).slice(0, 200);
    throw new Error(`Ursula refused to ${action} (${response.status}): ${text}`);
  };

  const read = async (stream: string, offset = "-1"): Promise<StreamBatch> => {
    const events: unknown[] = [];
    let next = offset;
    for (;;) {
      // Only the leader is sure to include every finished append.
      const query = `offset=${encodeURIComponent(next)}&consistency=leader`;
      const response = await send("GET", `${urlOf(stream)}?${query}`);
      if (response.status === 404) return { events, offset: next };
      await expectOk(response, `read ${stream}`);
      for (const line of (await response.text()).split("\n")) {
        if (line !== "") events.push(JSON.parse(line));
      }
      next = response.headers.get("stream-next-offset") ?? next;
      if (response.headers.get("stream-up-to-date") === "true") return { events, offset: next };
    }
  };

  return {
    read,

    async append(stream, events) {
      if (events.length === 0) return;
      const body = JSON.stringify(events);
      const response = await send("POST", urlOf(stream), body);
      if (response.status !== 404) {
        await expectOk(response, `append to ${stream}`);
        return;
      }
      await expectOk(await send("PUT", bucket), "create the bucket");
      await expectOk(await send("PUT", urlOf(stream)), `create ${stream}`);
      await expectOk(await send("POST", urlOf(stream), body), `append to ${stream}`);
    },

    async *follow(stream, signal) {
      let offset = "-1";
      while (!signal.aborted) {
        const first = await read(stream, offset);
        if (first.offset !== offset) {
          offset = first.offset;
          yield first;
        } else if (offset === "-1") {
          await delay(200); // The stream does not exist yet.
          continue;
        }
        for await (const batch of listen(urlOf(stream), offset, headers, signal)) {
          if (batch === "quiet") {
            // Ursula sends nothing on an idle stream, so a dead connection
            // looks like a quiet one. Reading shows whether it fell behind.
            const missed = await read(stream, offset);
            if (missed.offset === offset) continue;
            offset = missed.offset;
            yield missed;
            break;
          }
          offset = batch.offset;
          yield batch;
        }
        if (!signal.aborted) await delay(30);
      }
    },
  };
}

/**
 * Yields batches from one live connection until it ends, and `"quiet"` each
 * time nothing has arrived for a while.
 */
async function* listen(
  url: string,
  offset: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): AsyncGenerator<StreamBatch | "quiet"> {
  const connection = new AbortController();
  const stop = () => connection.abort();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const opening = setTimeout(stop, REQUEST_TIMEOUT_MS);
  try {
    const query = `offset=${encodeURIComponent(offset)}&live=sse`;
    const response = await fetch(`${url}?${query}`, { headers, signal: connection.signal });
    clearTimeout(opening);
    if (!response.ok || response.body === null) return;

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let events: unknown[] = [];
    let chunk = reader.read();
    for (;;) {
      const quiet = new AbortController();
      const next = await Promise.race([chunk, delay(QUIET_MS, quiet.signal)]);
      quiet.abort();
      if (next === undefined) {
        yield "quiet";
        continue;
      }
      if (next.done) return;
      buffer += next.value;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const data = frame.filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
        if (frame[0] === "event: data") {
          events.push(...data.filter(isJsonEvent).map((line) => JSON.parse(line)));
        } else if (frame[0] === "event: control") {
          // Events count only once their offset is known. A connection cut
          // before that repeats them, instead of skipping or doubling them.
          const control = JSON.parse(data.join("")) as { streamNextOffset: string };
          yield { events, offset: control.streamNextOffset };
          events = [];
        }
      }
      chunk = reader.read();
    }
  } catch {
    // A cut connection is ordinary. The caller reconnects from its offset.
  } finally {
    clearTimeout(opening);
    signal.removeEventListener("abort", stop);
    connection.abort();
  }
}

function isJsonEvent(line: string): boolean {
  return line.trim().startsWith("{");
}

function delay(ms: number, signal?: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve(undefined);
    }
    signal?.addEventListener("abort", done);
  });
}
