import { ParadeConfigurationError } from "../errors.ts";
import { Machine } from "../rules.ts";
import type { StreamBatch, Streams, StreamWriter } from "./streams.ts";

export type UrsulaOptions = {
  /** The server's address, for example `http://127.0.0.1:4437`. */
  readonly url: string;
  /** The bucket that holds this application's streams. Created when missing. */
  readonly bucket: string;
  /** Sent with every request, for example to a proxy that checks a login. */
  readonly headers?: Readonly<Record<string, string>>;
};

type Goal = "append" | "write" | "read" | "follow";
/** Ursula accepts each number of an id once, and only in order. */
type Producer = { readonly id: string; next: number };

/** The events and replies of packages/blood/ursula.blood. */
type Event =
  | {
      readonly type: "begin";
      goal: Goal;
      url: string;
      bucket: string;
      stream: string;
      offset?: string;
      now: number;
    }
  | {
      readonly type: "answered";
      status: number;
      startOffset: string | null;
      nextOffset: string | null;
      isUpToDate: boolean;
      text: string;
      now: number;
    }
  | { readonly type: "failed"; message: string; now: number }
  | { readonly type: "arrived"; text: string }
  | { readonly type: "woke"; now: number }
  | { readonly type: "quiet" | "written" | "closed" };
type Ask =
  | {
      readonly do: "send";
      method: string;
      url: string;
      hasBody: boolean;
      isNumbered: boolean;
      limitMs: number;
    }
  | { readonly do: "sleep"; ms: number }
  | { readonly do: "deliver"; offset: string }
  | { readonly do: "pass"; events: unknown[]; offset: string }
  | { readonly do: "listen"; url: string; limitMs: number; quietMs: number }
  | { readonly do: "wait"; quietMs: number }
  | { readonly do: "keep" | "keepSent" | "count" | "done" }
  | { readonly do: "fail"; message: string };

const now = () => performance.now();

/** Streams on an Ursula server (https://github.com/tonbo-io/ursula). */
export function ursulaStreams({ url, bucket, headers: extra }: UrsulaOptions): Streams {
  if (!/^[a-z0-9_-]{4,64}$/.test(bucket)) {
    throw new ParadeConfigurationError(
      "ursulaStreams() bucket must be 4 to 64 lowercase letters, digits, - or _.",
    );
  }
  const headers = { ...extra, "content-type": "application/json" };

  /** The live connections to each stream. */
  const following = new Map<string, Set<Live>>();
  const written = (stream: string): void => {
    for (const live of following.get(stream) ?? []) live.written();
  };

  /** Does what the rules ask for until they are done, and yields what was read. */
  async function* exchange(
    goal: Goal,
    stream: string,
    {
      offset,
      body,
      producer,
      signal,
    }: {
      offset?: string | undefined;
      body?: string;
      producer?: Producer;
      signal?: AbortSignal;
    } = {},
  ): AsyncGenerator<StreamBatch> {
    const rules = new Machine<Event, Ask[]>("ursula");
    let answer = "";
    let problem: unknown;
    let kept: unknown[] = [];
    let live: Live | undefined;

    const send = async (ask: Extract<Ask, { do: "send" }>): Promise<Event> => {
      try {
        const response = await fetch(ask.url, {
          method: ask.method,
          headers: ask.isNumbered ? { ...headers, ...numbered(producer!) } : headers,
          // Without a limit, a request caught by a server restart can wait forever.
          signal: AbortSignal.timeout(ask.limitMs),
          ...(ask.hasBody ? { body: body! } : {}),
        });
        answer = await response.text();
        return {
          type: "answered",
          status: response.status,
          startOffset: response.headers.get("stream-offset"),
          nextOffset: response.headers.get("stream-next-offset"),
          isUpToDate: response.headers.get("stream-up-to-date") === "true",
          text: response.ok ? "" : answer.slice(0, 200),
          now: now(),
        };
      } catch (error) {
        problem = error;
        return { type: "failed", message: String(error), now: now() };
      }
    };

    const leave = (left: Live): void => {
      left.close();
      const others = following.get(stream);
      others?.delete(left);
      if (others?.size === 0) following.delete(stream);
    };

    const place = { url, bucket, stream, ...(offset === undefined ? {} : { offset }) };
    let event: Event = { type: "begin", goal, ...place, now: now() };
    try {
      while (signal?.aborted !== true) {
        for (const ask of rules.step(event)) {
          switch (ask.do) {
            case "send":
              event = await send(ask);
              break;
            case "sleep":
              await delay(ask.ms, signal);
              event = { type: "woke", now: now() };
              break;
            case "keep":
              for (const line of answer.split("\n")) if (line !== "") kept.push(JSON.parse(line));
              break;
            case "keepSent":
              kept = JSON.parse(body!) as unknown[];
              break;
            case "count":
              producer!.next += 1;
              break;
            case "deliver":
              yield { events: kept, offset: ask.offset };
              kept = [];
              break;
            case "pass":
              yield ask;
              break;
            case "listen":
              if (live !== undefined) leave(live);
              live = new Live(ask, headers, signal);
              if (!following.has(stream)) following.set(stream, new Set());
              following.get(stream)!.add(live);
              event = await live.next(ask.quietMs);
              break;
            case "wait":
              event = await live!.next(ask.quietMs);
              break;
            case "done":
              return;
            case "fail":
              throw new Error(ask.message, { cause: problem });
          }
        }
      }
    } finally {
      if (live !== undefined) leave(live);
      rules.free();
    }
  }

  return {
    async append(stream, events) {
      if (events.length === 0) return;
      const answers = exchange("append", stream, { body: JSON.stringify(events) });
      for await (const _ of answers);
      written(stream);
    },

    read: (stream, offset) => only(exchange("read", stream, { offset })),

    follow: (stream, signal) => exchange("follow", stream, { signal }),

    writer(stream): StreamWriter {
      let producer: Producer | undefined;
      let last: Promise<unknown> = Promise.resolve();
      const write = async (body: string, offset: string | undefined): Promise<StreamBatch> => {
        const used = producer ?? { id: crypto.randomUUID(), next: 0 };
        const number = used.next;
        producer = undefined;
        const batch = await only(exchange("write", stream, { offset, body, producer: used }));
        if (used.next > number) producer = used;
        written(stream);
        return batch;
      };
      return (events, offset) => {
        const body = JSON.stringify(events);
        // One at a time: Ursula takes two requests with the same number for a repeat.
        const batch = last.then(() => write(body, offset));
        last = batch.catch(() => {});
        return batch;
      };
    },
  };
}

async function only(batches: AsyncIterable<StreamBatch>): Promise<StreamBatch> {
  let batch!: StreamBatch;
  for await (batch of batches);
  return batch;
}

const numbered = ({ id, next }: Producer) => ({
  "producer-id": id,
  "producer-epoch": "0",
  "producer-seq": String(next),
});

/** One live connection. */
class Live {
  readonly #connection = new AbortController();
  readonly #signal: AbortSignal | undefined;
  readonly #reader: Promise<ReadableStreamDefaultReader<string> | undefined>;
  /** Text that was asked for and has not arrived yet. */
  #text: Promise<Event> | undefined;
  #isWritten = false;
  #wake = (): void => {};

  constructor(
    { url, limitMs }: Extract<Ask, { do: "listen" }>,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal | undefined,
  ) {
    this.#signal = signal;
    signal?.addEventListener("abort", this.close, { once: true });
    const opening = setTimeout(this.close, limitMs);
    this.#reader = fetch(url, { headers, signal: this.#connection.signal })
      .then((response) =>
        response.ok ? response.body?.pipeThrough(new TextDecoderStream()).getReader() : undefined,
      )
      .finally(() => clearTimeout(opening));
  }

  /** Cut connections are ordinary, so every end is the same. */
  async next(quietMs: number): Promise<Event> {
    this.#text ??= this.#read().catch(() => ({ type: "closed" }));
    // A connection that is still opening is not quiet, and has a limit of its own.
    await this.#reader.catch(() => {});
    const quiet = new AbortController();
    this.#wake = () => quiet.abort();
    if (this.#isWritten) quiet.abort();
    const event = await Promise.race([this.#text, delay(quietMs, quiet.signal)]);
    quiet.abort();
    if (event === undefined) {
      const type = this.#isWritten ? "written" : "quiet";
      this.#isWritten = false;
      return { type };
    }
    this.#text = undefined;
    return event;
  }

  /** Tells it that this process has appended to the stream. */
  written(): void {
    this.#isWritten = true;
    this.#wake();
  }

  async #read(): Promise<Event> {
    const chunk = await (await this.#reader)?.read();
    if (chunk === undefined || chunk.done) return { type: "closed" };
    return { type: "arrived", text: chunk.value };
  }

  readonly close = (): void => {
    this.#signal?.removeEventListener("abort", this.close);
    this.#connection.abort();
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve(undefined);
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve(undefined);
    }
    signal?.addEventListener("abort", done);
  });
}
