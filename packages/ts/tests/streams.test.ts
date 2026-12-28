import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryStreams, ursulaStreams, type Streams } from "../src/index.ts";
import { writerOf } from "../src/streams/streams.ts";

/** Set to a running Ursula server, for example http://127.0.0.1:4437. */
declare const process: { env: Record<string, string | undefined> };
const ursulaUrl = process.env["PARADE_URSULA_URL"];

const implementations: [string, () => Streams][] = [["memoryStreams", memoryStreams]];
if (ursulaUrl !== undefined) {
  const bucket = `parade-test-${Date.now()}`;
  implementations.push(["ursulaStreams", () => ursulaStreams({ url: ursulaUrl, bucket })]);
}

const numbers = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ n: from + i }));

async function followUntil(streams: Streams, stream: string, count: number): Promise<unknown[]> {
  const stop = new AbortController();
  const seen: unknown[] = [];
  for await (const { events } of streams.follow(stream, stop.signal)) {
    seen.push(...events);
    if (seen.length >= count) stop.abort();
  }
  return seen;
}

describe.each(implementations)("%s", (_, create) => {
  const name = () => `s-${crypto.randomUUID()}`;

  it("reads a missing stream as empty, and events in order after that", async () => {
    const streams = create();
    const stream = name();
    const empty = await streams.read(stream);
    expect(empty.events).toEqual([]);
    await streams.append(stream, numbers(0, 2));
    const first = await streams.read(stream, empty.offset);
    expect(first.events).toEqual(numbers(0, 2));
    await streams.append(stream, numbers(2, 2));
    expect((await streams.read(stream, first.offset)).events).toEqual(numbers(2, 2));
    expect((await streams.read(stream)).events).toEqual(numbers(0, 4));
  });

  it("keeps the offset while nothing is written", async () => {
    const streams = create();
    const stream = name();
    await streams.append(stream, numbers(0, 1));
    const { offset } = await streams.read(stream);
    expect((await streams.read(stream, offset)).offset).toBe(offset);
  });

  it("follows a stream that does not exist yet, without gaps or repeats", async () => {
    const streams = create();
    const stream = name();
    const seen = followUntil(streams, stream, 60);
    for (let i = 0; i < 20; i += 1) await streams.append(stream, numbers(i * 3, 3));
    expect(await seen).toEqual(numbers(0, 60));
  });

  it("stops following when the signal aborts on a quiet stream", async () => {
    const streams = create();
    const stream = name();
    await streams.append(stream, numbers(0, 1));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    for await (const batch of streams.follow(stream, stop.signal)) void batch;
    expect(stop.signal.aborted).toBe(true);
  });

  it("creates one stream for appends that race to create it", async () => {
    const streams = create();
    const stream = name();
    await Promise.all(numbers(0, 10).map((event) => streams.append(stream, [event])));
    expect((await streams.read(stream)).events).toHaveLength(10);
  });

  it("keeps streams with long names apart", async () => {
    const streams = create();
    const long = `${name()}-${"x".repeat(100)}`;
    await streams.append(`${long}.1`, numbers(1, 1));
    await streams.append(`${long}.2`, numbers(2, 1));
    expect((await streams.read(`${long}.1`)).events).toEqual(numbers(1, 1));
    expect((await streams.read(`${long}.2`)).events).toEqual(numbers(2, 1));
  });

  it("returns what a writer has not seen yet, up to and including its own events", async () => {
    const streams = create();
    const stream = name();
    const [one, two] = [writerOf(streams, stream), writerOf(streams, stream)];
    const first = await one(numbers(0, 2));
    expect(first.events).toEqual(numbers(0, 2));
    const second = await one(numbers(2, 1), first.offset);
    expect(second.events).toEqual(numbers(2, 1));
    expect((await two(numbers(3, 1))).events).toEqual(numbers(0, 4));
    expect((await one(numbers(4, 1), second.offset)).events).toEqual(numbers(3, 2));
    expect((await streams.read(stream)).events).toEqual(numbers(0, 5));
  });

  it("keeps every event of a writer that is asked for many at once", async () => {
    const streams = create();
    const stream = name();
    const writers = [writerOf(streams, stream), writerOf(streams, stream)];
    const writes = numbers(0, 40).map((event) => writers[event.n % 2]!([event]));
    for (const { events } of await Promise.all(writes)) expect(events).not.toHaveLength(0);
    const { events } = await streams.read(stream);
    expect((events as { n: number }[]).map(({ n }) => n).sort((a, b) => a - b)).toEqual(
      numbers(0, 40).map(({ n }) => n),
    );
  });

  it("carries text in any script", async () => {
    const streams = create();
    const stream = name();
    const events = [{ text: 'line\n\nbreak "quoted" 日本語 \u2028 🎉' }];
    const followed = followUntil(streams, stream, 1);
    await streams.append(stream, events);
    expect((await streams.read(stream)).events).toEqual(events);
    expect(await followed).toEqual(events);
  });
});

describe.runIf(ursulaUrl !== undefined)("requests to Ursula", () => {
  const sent: string[] = [];
  const url = () => `${ursulaUrl}/parade-requests/${crypto.randomUUID()}`;
  const open = (at: string) => {
    const [bucket, stream] = at.split("/").slice(-2) as [string, string];
    return { streams: ursulaStreams({ url: ursulaUrl!, bucket }), stream };
  };
  /** Counts requests, and lets a test lose the answer to one that Ursula has carried out. */
  const watch = (isLost: (method: string) => boolean = () => false) => {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit = {}) => {
      const response = await real(address, init);
      sent.push(init.method ?? "GET");
      if (isLost(init.method ?? "GET")) throw new TypeError("The connection was cut.");
      return response;
    });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    sent.length = 0;
  });

  it("sends one for each write while nobody else writes", async () => {
    const { streams, stream } = open(url());
    watch();
    const write = writerOf(streams, stream);
    let offset: string | undefined;
    for (let i = 0; i < 4; i += 1) ({ offset } = await write(numbers(i, 1), offset));
    expect(sent).toEqual(["PUT", "POST", "POST", "POST"]);
    expect((await streams.read(stream)).events).toEqual(numbers(0, 4));
  });

  it("writes once when the answer to a write is lost", async () => {
    const { streams, stream } = open(url());
    const write = writerOf(streams, stream);
    const { offset } = await write(numbers(0, 1));
    watch((method) => method === "POST" && sent.length === 1);
    const { events } = await write(numbers(1, 1), offset);
    expect(events).toEqual(numbers(1, 1));
    expect(sent).toEqual(["POST", "POST"]);
    expect((await streams.read(stream)).events).toEqual(numbers(0, 2));
  });

  it("notices that a live connection is dead", async () => {
    const { streams, stream } = open(url());
    await streams.append(stream, numbers(0, 1));
    const real = globalThis.fetch;
    let opened = 0;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit = {}) => {
      if (!address.includes("live=sse") || (opened += 1) > 1) return await real(address, init);
      return new Response(new ReadableStream());
    });
    const seen = followUntil(streams, stream, 2);
    await vi.waitFor(() => expect(opened).toBe(1));
    await open(`parade-requests/${stream}`).streams.append(stream, numbers(1, 1));
    expect(await seen).toEqual(numbers(0, 2));
    expect(opened).toBe(2);
  });

  it("goes on in a stream that was deleted and made again", async () => {
    const at = url();
    const { streams, stream } = open(at);
    const write = writerOf(streams, stream);
    let { offset } = await write(numbers(0, 1));
    for (let i = 1; i < 4; i += 1) ({ offset } = await write(numbers(i, 1), offset));
    expect((await fetch(at, { method: "DELETE" })).ok).toBe(true);
    await streams.append(stream, numbers(4, 4));
    await write(numbers(8, 1), offset);
    await write(numbers(9, 1), offset);
    expect((await streams.read(stream)).events).toEqual(numbers(4, 6));
  });
});

it.each(["abc", "Uppercase", "with space", "x".repeat(65)])(
  "refuses the bucket name %j",
  (bucket) => {
    expect(() => ursulaStreams({ url: "http://127.0.0.1:1", bucket })).toThrow("lowercase");
  },
);
