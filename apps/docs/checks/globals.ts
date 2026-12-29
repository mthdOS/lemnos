/**
 * What the examples in `content/` leave to the reader: functions of the reader's own app, and values that an earlier
 * example on the same page defined.
 */
import type * as Package from "@mthd/parade";
import type * as zod from "zod";
import type * as protocol from "../../../packages/ts/src/schema.ts";

type Merge = { commit: string };
type MergeInput = { pull: number; lines: number };
type Options = { idempotencyKey: string; signal?: AbortSignal };
type Pull = { pull: number; lines: number; diff: string };

declare global {
  // The interface of standardschema.dev, as the reference names it.
  type StandardSchemaV1<Input = unknown, Output = Input> = protocol.StandardSchemaV1<Input, Output>;
  type SchemaOutput<Schema extends StandardSchemaV1> = protocol.SchemaOutput<Schema>;
  type SchemaInput<Schema extends StandardSchemaV1> = NonNullable<
    Schema["~standard"]["types"]
  >["input"];

  const z: typeof zod.z;
  const assert: typeof import("node:assert/strict");

  // The reader's Git host.
  const git: {
    merge(input: MergeInput, options: Options): Promise<Merge>;
    comment(comment: { pull: number; text: string; reference: string }): Promise<{ id: string }>;
    findComment(reference: string): Promise<{ id: string } | undefined>;
  };
  class MergeConflict extends Error {}

  // The rest of the reader's app.
  const logger: { error(details: object): void };
  const app: {
    post(path: string, handle: (request: WebRequest, response: WebResponse) => unknown): void;
  };
  type WebRequest = { body: { approvalId: string; approved: boolean } };
  type WebResponse = { status(code: number): WebResponse; end(): void; json(body: unknown): void };
  const user: { id: string };
  const pool: import("pg").Pool;
  function createReviewer(services: {
    findProblem(diff: string): Promise<string | null>;
    merge(input: MergeInput, options: Options): Promise<Merge>;
  }): Package.Agent<Pull, string>;
  function isTooBusy(error: unknown): boolean;
  function askManager(request: { capability: string }): Promise<{ approved: boolean }>;
  function askInChat(text: string, input: unknown): Promise<string>;
  function postInChat(message: { text: string; input: unknown; approvalId: string }): Promise<void>;
  function signedInUser(request: WebRequest): Promise<{ isManager: boolean }>;
  function mayMerge(principalId: string, pull: number): Promise<boolean>;
  function mayComment(principalId: string, pull: number): Promise<boolean>;
  function showMerge(merge: Merge): void;
  function showError(error: unknown): void;
  function tellTeam(text: string, details: Package.ExecutionEvidence | string): Promise<void>;
  function findProblem(diff: string): Promise<string | null>;
  function askModel(
    messages: string[],
    signal: AbortSignal,
  ): Promise<{ text: string; comment?: string }>;
  function askLargeModel(prompt: string): Promise<string>;
  function askSmallModel(prompt: string): Promise<string>;

  // Defined by an earlier example.
  const mergePull: Package.Capability<MergeInput, Merge>;
  const postComment: Package.Capability<{ pull: number; text: string }, { id: string }>;
  const reviewer: Package.Agent<Pull, string>;
  const lead: Package.Agent<{ pulls: Pull[] }, string[]>;
  const reviewerV1: Package.Agent<Pull, string>;
  const reviewerV2: Package.Agent<Pull, string>;
  function databaseStore(): Package.ExecutionStore;
  const parade: ReturnType<typeof Package.createParade>;
  const store: Package.ExecutionStore;
  const streams: Package.Streams;
  const swarm: Package.Swarm;
  const worker: Package.Worker;
  const task: Package.Task;
  const run: Awaited<ReturnType<typeof swarm.start<Pull, string>>>;
  const request: Package.ExecutionRequest & { input: MergeInput };
  const { runId, input, principalId }: { runId: string; input: Pull; principalId: string };
  const pulls: Pull[];
  const messages: string[];
  const text: string;
  const outline: string;
}
