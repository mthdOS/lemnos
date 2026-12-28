import type { Streams } from "../streams/streams.ts";
import { RunState, type RunEvent } from "./run.ts";

export const RUNS_STREAM = "runs";
export const runStream = (run: string) => `run-${run}`;

/** One line in the list of runs, which tells workers what to follow. */
export type RunListEvent = { readonly type: "started" | "ended"; readonly run: string };

type LiveRunOptions = {
  readonly streams: Streams;
  readonly append: Streams["append"];
  readonly run: string;
  readonly onChange: (run: LiveRun) => void;
  /** Hears about each claim that counts, which shows that its worker is alive. */
  readonly onClaim: (worker: string) => void;
  readonly onError: (error: unknown) => void;
};

/**
 * One run as this process sees it: state that follows the stream, and a way to
 * write a line and learn whether it counted. All workers in a process share
 * one, so a run costs one connection however many workers there are.
 */
export class LiveRun {
  readonly id: string;
  readonly state = new RunState();
  readonly #options: LiveRunOptions;
  readonly #waiting = new Map<string, (counted: boolean) => void>();
  readonly #closed = new AbortController();

  constructor(options: LiveRunOptions) {
    this.#options = options;
    this.id = options.run;
    void this.#follow();
  }

  /**
   * Resolves once the line has come back through the stream, because only its
   * place in the stream decides whether it counted.
   */
  async write(event: RunEvent): Promise<boolean> {
    if (this.#closed.signal.aborted) return false;
    const counted = new Promise<boolean>((resolve) => this.#waiting.set(event.op, resolve));
    try {
      await this.#options.append(runStream(this.id), [event]);
    } catch (error) {
      this.#waiting.delete(event.op);
      throw error;
    }
    return await counted;
  }

  /** Stops following. A line that is still on its way can no longer count. */
  close(): void {
    this.#closed.abort();
    for (const resolve of this.#waiting.values()) resolve(false);
    this.#waiting.clear();
  }

  async #follow(): Promise<void> {
    const { signal } = this.#closed;
    while (!signal.aborted) {
      try {
        // Starting over after an error is safe: lines already applied are ignored.
        for await (const batch of this.#options.streams.follow(runStream(this.id), signal)) {
          for (const event of batch.events as RunEvent[]) {
            const isNew = this.state.apply(event);
            if (isNew && event.type === "claim") this.#options.onClaim(event.worker);
            const resolve = this.#waiting.get(event.op);
            this.#waiting.delete(event.op);
            resolve?.(isNew);
          }
          this.#options.onChange(this);
        }
      } catch (error) {
        this.#options.onError(error);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }
}
