/**
 * What the examples in `content/` leave to the reader: functions of the reader's own app, and values that an earlier
 * example on the same page defined.
 */
import type * as Package from "@mthd/parade";
import type * as zod from "zod";
import type * as protocol from "../../../packages/ts/src/schema.ts";

type Published = { url: string };
type PublishInput = { name: string; version: string };
type Options = { idempotencyKey: string; signal?: AbortSignal };
type Upgrade = { version: string; packages: string[] };

declare global {
  // The interface of standardschema.dev, as the reference names it.
  type StandardSchemaV1<Input = unknown, Output = Input> = protocol.StandardSchemaV1<Input, Output>;
  type SchemaOutput<Schema extends StandardSchemaV1> = protocol.SchemaOutput<Schema>;
  type SchemaInput<Schema extends StandardSchemaV1> = NonNullable<
    Schema["~standard"]["types"]
  >["input"];

  const z: typeof zod.z;
  const assert: typeof import("node:assert/strict");

  // The services that the reader's actions call.
  const registry: {
    publish(input: PublishInput, options: Options): Promise<Published>;
    find(key: string): Promise<Published | undefined>;
  };
  const loadBalancer: {
    shift(input: { version: string; percent: number }, options: Options): Promise<void>;
  };
  class VersionExists extends Error {}

  // The rest of the reader's app.
  const logger: { error(details: object): void };
  const app: {
    post(path: string, handle: (request: WebRequest, response: WebResponse) => unknown): void;
  };
  type WebRequest = { body: { approvalId: string; approved: boolean } };
  type WebResponse = { status(code: number): WebResponse; end(): void; json(body: unknown): void };
  const user: { id: string };
  const pool: import("pg").Pool;
  function isTooBusy(error: unknown): boolean;
  function createAgents(services: {
    runTests(name: string): Promise<string | null>;
    publish(input: PublishInput, options: Options): Promise<Published>;
  }): {
    lead: Package.Agent<Upgrade, string>;
    checker: Package.Agent<{ name: string }, string | null>;
  };
  function askManager(request: { capability: string }): Promise<{ approved: boolean }>;
  function askInChat(text: string, input: unknown): Promise<string>;
  function postInChat(message: { text: string; input: unknown; approvalId: string }): Promise<void>;
  function signedInUser(request: WebRequest): Promise<{ isManager: boolean }>;
  function mayPublish(principalId: string, name: string): Promise<boolean>;
  function mayDeploy(principalId: string): Promise<boolean>;
  function showRelease(release: Published): void;
  function showError(error: unknown): void;
  function tellTeam(text: string, details: Package.ExecutionEvidence | string): Promise<void>;
  function readPackage(name: string): Promise<string>;
  function runTests(name: string, code: string): Promise<string | null>;
  function proposeFix(code: string, problem: string, signal: AbortSignal): Promise<string>;
  function askModel(
    messages: string[],
    signal: AbortSignal,
  ): Promise<{ text: string; question?: string }>;
  function askLargeModel(prompt: string): Promise<string>;
  function askSmallModel(prompt: string): Promise<string>;

  // Defined by an earlier example.
  const publishPackage: Package.Capability<PublishInput, Published>;
  const askOwner: Package.Capability<{ name: string; text: string }, void>;
  const checker: Package.Agent<{ name: string }, string | null>;
  const lead: Package.Agent<Upgrade, string>;
  const leadV1: Package.Agent<Upgrade, string>;
  const leadV2: Package.Agent<Upgrade, string>;
  function databaseStore(): Package.ExecutionStore;
  const parade: ReturnType<typeof Package.createParade>;
  const store: Package.ExecutionStore;
  const streams: Package.Streams;
  const swarm: Package.Swarm;
  const worker: Package.Worker;
  const task: Package.Task;
  const run: Awaited<ReturnType<typeof swarm.start<Upgrade, string>>>;
  const request: Package.ExecutionRequest & { input: PublishInput };
  const { runId, input, principalId }: { runId: string; input: Upgrade; principalId: string };
  const packages: string[];
  const messages: string[];
  const text: string;
  const outline: string;
}
