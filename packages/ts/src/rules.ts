import compile from "#rules";

/** The WebAssembly interface that packages/blood/exports.blood defines. */
type Exports = {
  readonly memory: WebAssembly.Memory;
  __wasm_call_ctors?(): void;
  blood_alloc(size: number, alignment: number): number;
  blood_free(pointer: number, size: number): void;
  parade_new(kind: number): bigint;
  parade_step(machine: bigint, event: number, size: number): bigint;
  parade_take(machine: bigint, reply: number, size: number): void;
  parade_free(machine: bigint): void;
};

const KINDS = {
  action: 0,
  claims: 1,
  input: 2,
  worker: 3,
  run: 4,
  approval: 5,
  ursula: 6,
  store: 7,
  stream: 8,
  followers: 9,
} as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Above this, a copy of the rules is left to its machines and then collected. */
const LARGE = 16 * 1024 * 1024;
let loaded: Exports | undefined;
/** Frees machines that nobody called `free` on, such as an in-memory store's. */
const forgotten =
  // Older Cloudflare Workers settings lack it. Their isolates are short-lived.
  typeof FinalizationRegistry === "undefined"
    ? undefined
    : new FinalizationRegistry<() => void>((free) => free());

function load(): Exports {
  const wasm = new WebAssembly.Instance(compile()).exports as unknown as Exports;
  wasm.__wasm_call_ctors?.();
  return wasm;
}

/**
 * One state machine from Parade's rules, which are written in Blood and shared
 * by every language. It does nothing by itself: it is told what happened and
 * answers with what to do next.
 */
export class Machine<Event, Reply> {
  readonly #wasm: Exports;
  readonly #handle: bigint;

  constructor(kind: keyof typeof KINDS) {
    let wasm = (loaded ??= load());
    let handle = wasm.parade_new(KINDS[kind]);
    // One copy of the rules has room for about a thousand machines.
    if (handle === 0n) handle = (wasm = loaded = load()).parade_new(KINDS[kind]);
    if (handle === 0n) throw new Error("Parade's rules are out of memory.");
    this.#wasm = wasm;
    this.#handle = handle;
    forgotten?.register(this, () => wasm.parade_free(handle), this);
  }

  step(event: Event): Reply {
    const bytes = encoder.encode(JSON.stringify(event));
    const size = this.#lend(bytes.length, (pointer, memory) => {
      memory().set(bytes);
      return Number(this.#wasm.parade_step(this.#handle, pointer, bytes.length));
    });
    if (size === 0) throw new Error("Parade's rules could not read an event.");
    return this.#lend(size, (pointer, memory) => {
      this.#wasm.parade_take(this.#handle, pointer, size);
      return JSON.parse(decoder.decode(memory())) as Reply;
    });
  }

  free(): void {
    forgotten?.unregister(this);
    this.#wasm.parade_free(this.#handle);
    // WebAssembly memory never shrinks, so one large input must not hold it for good.
    if (this.#wasm === loaded && this.#wasm.memory.buffer.byteLength > LARGE) loaded = undefined;
  }

  /** Lends out a piece of the machine's memory, which moves whenever it grows. */
  #lend<Result>(size: number, use: (pointer: number, memory: () => Uint8Array) => Result): Result {
    const { memory, blood_alloc, blood_free } = this.#wasm;
    const pointer = blood_alloc(size, 16) >>> 0;
    if (pointer === 0) throw new Error("Parade's rules are out of memory.");
    const result = use(pointer, () => new Uint8Array(memory.buffer, pointer, size));
    blood_free(pointer, size);
    return result;
  }
}
