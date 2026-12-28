import { describe, expect, it } from "vitest";
import { memoryStreams, ursulaStreams, type Streams } from "../src/index.ts";
import { joinAppends } from "../src/streams/joined.ts";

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

describe("joinAppends", () => {
  it("sends what was written during one append together in the next", async () => {
    const streams = memoryStreams();
    const batches: number[] = [];
    const append = joinAppends({
      ...streams,
      append: async (stream, events) => {
        batches.push(events.length);
        await streams.append(stream, events);
      },
    });
    await Promise.all(numbers(0, 10).map((event) => append("s", [event])));
    expect(batches).toEqual([1, 9]);
    expect((await streams.read("s")).events).toEqual(numbers(0, 10));
  });

  it("rejects only the append that is not JSON", async () => {
    const append = joinAppends(memoryStreams());
    const good = append("s", [{ n: 1 }]);
    await expect(append("s", [{ n: 1n }])).rejects.toThrow(TypeError);
    await good;
  });
});
