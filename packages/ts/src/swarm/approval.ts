import { ParadeConfigurationError } from "../errors.ts";
import type { ApprovalDecision, ApproveHandler } from "../execution/execute.ts";
import { Machine } from "../rules.ts";
import type { Streams } from "../streams/streams.ts";
import { runStream } from "./protocol.ts";

export const DAY_MS = 86_400_000;

/**
 * `pending` lets the task wait for `swarm.decide()` without holding a worker.
 * Without an answer in `expiresInMs`, a day unless given, the action is rejected.
 */
export type SwarmApprovalDecision =
  | ApprovalDecision
  | { readonly pending: true; readonly expiresInMs?: number };

/**
 * Decides on one request that needs approval. It can be called again with the
 * same `approvalId`, when a worker dies before the answer or the wait is saved.
 */
export type SwarmApproveHandler = (
  request: Parameters<ApproveHandler>[0] & { readonly approvalId: string },
) => SwarmApprovalDecision | Promise<SwarmApprovalDecision>;

export type SwarmDecision = { readonly approvalId: string; readonly approved: boolean };

type Approval = { readonly hasRun: boolean; readonly approved: boolean | null };

export function isPending(
  decision: SwarmApprovalDecision,
): decision is Extract<SwarmApprovalDecision, { pending: true }> {
  const { pending, expiresInMs = DAY_MS } = (decision ?? {}) as Record<string, unknown>;
  return pending === true && Number(expiresInMs) > 0 && Number.isFinite(expiresInMs);
}

export async function decide(
  streams: Streams,
  { approvalId, approved }: SwarmDecision,
): Promise<{ readonly approved: boolean }> {
  if (typeof approved !== "boolean") {
    throw new ParadeConfigurationError("decide() approved must be true or false.");
  }
  // An approval ID is runId/taskId/step/executionId.
  const parts = String(approvalId).split("/");
  if (parts.length !== 4 || !parts.every(Boolean)) {
    throw new ParadeConfigurationError("decide() needs the approvalId that approve() was given.");
  }
  const stream = runStream(parts[0]!);
  const read = async (): Promise<Approval> => {
    const rules = new Machine<object, Approval>("approval");
    try {
      return rules.step({ approvalId, lines: (await streams.read(stream)).events });
    } finally {
      rules.free();
    }
  };
  const before = await read();
  if (!before.hasRun) throw new Error(`There is no run "${parts[0]}".`);
  if (before.approved !== null) return { approved: before.approved };
  const op = crypto.randomUUID();
  const line = { type: "decide", op, approval: approvalId, approved, at: Date.now() };
  await streams.append(stream, [line]);
  return { approved: (await read()).approved! };
}
