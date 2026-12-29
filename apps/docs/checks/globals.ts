/**
 * What the examples in `content/` leave to the reader: functions of the reader's own app, and values that an earlier
 * example on the same page defined.
 */
import type * as Package from "@mthd/parade";
import type * as zod from "zod";
import type * as protocol from "../../../packages/ts/src/schema.ts";

type Refund = { refundId: string };
type RefundInput = { paymentId: string; amount: number };
type Options = { idempotencyKey: string; signal?: AbortSignal };
type Ticket = { paymentId: string; message: string };

declare global {
  // The interface of standardschema.dev, as the reference names it.
  type StandardSchemaV1<Input = unknown, Output = Input> = protocol.StandardSchemaV1<Input, Output>;
  type SchemaOutput<Schema extends StandardSchemaV1> = protocol.SchemaOutput<Schema>;
  type SchemaInput<Schema extends StandardSchemaV1> = NonNullable<
    Schema["~standard"]["types"]
  >["input"];

  const z: typeof zod.z;
  const assert: typeof import("node:assert/strict");

  // The reader's payment provider.
  const payments: {
    refund(input: RefundInput, options: Options): Promise<Refund>;
    charge(input: { cardId: string; amount: number }, options: Options): Promise<{ id: string }>;
  };
  class CardDeclined extends Error {}

  // The rest of the reader's app.
  const mail: {
    send(message: {
      template: string;
      invoiceId: string;
      reference: string;
    }): Promise<{ id: string }>;
    findByReference(reference: string): Promise<{ id: string } | undefined>;
  };
  const logger: { error(details: object): void };
  const app: {
    post(path: string, handle: (request: WebRequest, response: WebResponse) => unknown): void;
  };
  type WebRequest = { body: { approvalId: string; approved: boolean } };
  type WebResponse = { status(code: number): WebResponse; end(): void; json(body: unknown): void };
  const user: { id: string };
  const pool: import("pg").Pool;
  function createClerk(services: {
    chooseAmount(message: string): Promise<number>;
    refund(input: RefundInput, options: Options): Promise<Refund>;
  }): Package.Agent<Ticket, string>;
  function isTooBusy(error: unknown): boolean;
  function askManager(request: { capability: string }): Promise<{ approved: boolean }>;
  function askInChat(text: string, input: unknown): Promise<string>;
  function postInChat(message: { text: string; input: unknown; approvalId: string }): Promise<void>;
  function signedInUser(request: WebRequest): Promise<{ isManager: boolean }>;
  function mayRefund(principalId: string, paymentId: string): Promise<boolean>;
  function maySendInvoices(principalId: string): Promise<boolean>;
  function ownsCard(principalId: string, cardId: string): Promise<boolean>;
  function showReceipt(refund: Refund): void;
  function showError(error: unknown): void;
  function askSupport(text: string, details: Package.ExecutionEvidence | string): Promise<void>;
  function chooseAmount(message: string): Promise<number>;
  function askModel(
    messages: string[],
    signal: AbortSignal,
  ): Promise<{ text: string; refund?: { amount: number } }>;
  function askLargeModel(prompt: string): Promise<string>;
  function askSmallModel(prompt: string): Promise<string>;

  // Defined by an earlier example.
  const refundPayment: Package.Capability<RefundInput, Refund>;
  const clerk: Package.Agent<Ticket, string>;
  const lead: Package.Agent<{ tickets: Ticket[] }, string[]>;
  const supportV1: Package.Agent<Ticket, string>;
  const supportV2: Package.Agent<Ticket, string>;
  function databaseStore(): Package.ExecutionStore;
  const parade: ReturnType<typeof Package.createParade>;
  const store: Package.ExecutionStore;
  const streams: Package.Streams;
  const swarm: Package.Swarm;
  const worker: Package.Worker;
  const task: Package.Task;
  const run: Awaited<ReturnType<typeof swarm.start<Ticket, string>>>;
  const request: Package.ExecutionRequest & { input: RefundInput };
  const { runId, input, principalId }: { runId: string; input: Ticket; principalId: string };
  const tickets: Ticket[];
  const messages: string[];
  const text: string;
  const outline: string;
}
