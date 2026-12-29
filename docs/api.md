# Public API

Parade has four primary concepts: a **capability** defines one application action, a **Parade executor** checks and runs one request for it, an **agent** defines a role that works through steps, and a **swarm** runs agents in many processes.

## Usage

```ts
const publish = capability({
  name: "packages.publish",
  input: schema,

  authorize: async ({ principalId, input }) => {
    return mayPublish(principalId, input.name);
  },

  approval: ({ input }) => input.version.endsWith(".0.0"),

  execute: async (input, context) => {
    return registry.publish({
      ...input,
      idempotencyKey: context.idempotencyKey,
      signal: context.signal,
    });
  },
});

const parade = createParade({
  store: memoryStore(),
  approve: async (request) => requestHumanApproval(request),
});

const result = await parade.execute(publish, {
  input: {
    name: "dates",
    version: "2.0.1",
  },
  principalId: user.id,
  idempotencyKey: request.id,
  signal: request.signal,
});
```

## Capability

`capability()` defines one named application action. It declares the input schema, the authorization check, the optional approval policy, and the application function to run. Only the Parade executor calls that function.

```ts
export type Capability<Output, Result> = {
  readonly name: string;
};

export function capability<Schema extends StandardSchemaV1, Result>(definition: {
  readonly name: string;
  readonly input: Schema;
  readonly authorize: (request: {
    readonly principalId: string;
    readonly input: SchemaOutput<Schema>;
  }) => boolean | Promise<boolean>;
  readonly approval?: (request: {
    readonly principalId: string;
    readonly input: SchemaOutput<Schema>;
  }) => boolean;
  readonly execute: (
    input: SchemaOutput<Schema>,
    context: ExecutionContext,
  ) => Result | Promise<Result>;
  readonly recover?: Recovery<SchemaOutput<Schema>, Result>;
}): Capability<SchemaOutput<Schema>, Result>;
```

`name` is a stable, non-empty application-defined identifier.

`input` is a [Standard Schema](https://standardschema.dev) V1 schema: Zod, Valibot, ArkType, or a hand-written object exposing a `~standard` property with `version: 1` and a `validate` function. `capability()` checks this shape at construction time and rejects a schema that does not conform. Parade never calls a schema's own methods (`parse`, `safeParse`) and never depends on a validation library; it consumes only the `~standard` protocol.

`authorize`, `approval`, and `execute` receive the schema's validated *output* type, inferred as `SchemaOutput<Schema>` from the schema's `types` field. When a schema transforms its input, the capability receives the transformed output. A schema that does not declare `types` still validates correctly at runtime; only compile-time inference is unavailable.

`authorize` receives validated input and returns whether the principal may execute the capability. Only returning `true` allows execution. Any other value, and an error that it throws, gives `denied`.

`approval` is optional. Returning `false` does not require approval for that request; any other value, including a Promise from an `async` policy, requires it. A thrown error settles `rejected`. Approval policy is capability-specific, while the executor obtains the approval decision.

`execute` is ordinary application code. It receives validated input and the per-execution context. It must use the supplied `AbortSignal` cooperatively when the underlying operation supports it.

`recover` is optional and used only by swarms. See "Recovery of an action".

Invalid input rejects `parade.execute()` with `InvalidInputError` before any claim, authorization, approval, or execution. Its `issues` property carries the schema's Standard Schema issues verbatim (`message`, optional `path`). Input that the schema accepts but that cannot be compared, such as a `Map` or `NaN`, rejects with `UnfingerprintableValueError`, also before any claim.

`StandardSchemaV1`, `SchemaOutput`, and `InvalidInputError` are Parade's internal names for the protocol above. None are exported from the package root; a caller writes an ordinary Standard Schema V1 schema (or uses one from Zod, Valibot, or ArkType) and never imports Parade's internal types. `InvalidInputError` is identified by `error.name === "InvalidInputError"` and its `issues` property, not by an exported class.

## Parade executor

`createParade()` creates the executor. Every request takes the same steps in the executor: validate, claim the idempotency key, authorize, obtain approval when needed, execute, and record the outcome.

```ts
export function createParade(options: {
  readonly store: ExecutionStore;
  readonly approve?: (request: {
    readonly capability: string;
    readonly principalId: string;
    readonly input: unknown;
    readonly idempotencyKey: string;
  }) =>
    | { readonly approved: boolean; readonly evidence?: unknown }
    | Promise<{ readonly approved: boolean; readonly evidence?: unknown }>;
  readonly timeoutMs?: number;
}): {
  execute<Output, Result>(
    capability: Capability<Output, Result>,
    request: ExecutionRequest,
  ): Promise<ExecutionResult<Result>>;
};
```

`timeoutMs` must be a number greater than 0 and at most 2,147,483,647; `createParade()` throws `ParadeConfigurationError` otherwise. `timeoutMs` aborts the execution's effective `AbortSignal` after the configured duration, counted from the call to `parade.execute()`. That includes the time `approve` takes. Cancellation is cooperative. Parade continues awaiting `execute()` until it settles, so capability code and downstream APIs must observe `context.signal` for the timeout to interrupt work. The timeout does not roll back a side effect or bound the wall-clock duration of `execute()`.

## Execution request and context

```ts
export type ExecutionRequest = {
  readonly input: unknown;
  readonly principalId: string;
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
};

export type ExecutionContext = {
  readonly principalId: string;
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
};
```

`principalId` and `idempotencyKey` must be non-empty strings. The caller supplies both. Parade never infers either value from process state.

The context signal combines the caller signal and Parade's optional timeout. It follows native `AbortSignal` semantics.

## Approval

The application supplies `approve` when any capability can require approval. Parade passes the capability name, principal ID, validated input, and idempotency key. An absent approver, an invalid decision, a rejected decision, or an approver error prevents execution. The handler can return optional evidence, but Parade does not expose or persist it. The application approval system must retain any required audit evidence.

## Results and outcomes

`execute()` resolves expected execution outcomes as explicit results. It rejects when the request cannot start, for example because of invalid request metadata, invalid capability input, or a store claim failure.

```ts
export type ExecutionResult<Result> =
  | {
      readonly status: "succeeded";
      readonly result: Result;
      readonly evidence: ExecutionEvidence;
    }
  | {
      readonly status: "denied" | "rejected" | "failed" | "cancelled";
      readonly error: unknown;
      readonly evidence: ExecutionEvidence;
    }
  | {
      readonly status: "unknown";
      readonly error: unknown;
      readonly evidence: ExecutionEvidence;
    };

export type ExecutionEvidence = {
  readonly executionId: string;
  readonly capability: string;
  readonly principalId: string;
  readonly idempotencyKey: string;
  readonly inputFingerprint: string;
};
```

- `succeeded` means `execute` returned.
- `denied` means authorization did not allow the action.
- `rejected` means required approval was unavailable or not granted.
- `failed` means Parade knows the request failed. Current cases are an idempotency conflict, an explicit `knownFailure()` from capability execution, and an unexpected internal error after the claim but before `execute` started (nothing ran).
- `cancelled` means cancellation prevented side-effect execution. It is recorded only if the key was already claimed. Before that, nothing is saved, and the same request can run later.
- `unknown` means Parade cannot confirm the intended terminal result. A side effect can already have committed. If `execute` rejects after a timeout or cancellation, the result is `unknown`, unless it throws `knownFailure()`. If the store cannot record an outcome, the result is `unknown`, whatever the outcome was. A call that stops waiting for an identical in-progress request, because its signal aborted or `timeoutMs` elapsed, also returns `unknown`. Callers must check what happened before retrying `unknown`.

`failed` does not state whether the error is retryable, permanent, or part of a specific error category. Application policy must make those decisions.

Parade treats a thrown or rejected `execute` call as `unknown` by default. Only application code knows whether its side effect can commit before an error surfaces. This default keeps Parade from reporting an action that may have happened as an ordinary failure.

## Known failure

For errors from capability execution, `knownFailure(cause)` is the explicit exception to the `unknown` default. A capability's `execute` function throws it only when application code proves that no side effect committed. Parade then settles `failed` instead of `unknown`.

```ts
export function knownFailure(cause: unknown): Error;
```

```ts
execute: async (input, context) => {
  try {
    return await provider.charge(input);
  } catch (cause) {
    if (providerRejectedBeforeCommit(cause)) throw knownFailure(cause);
    throw cause; // stays unknown: the side effect may have committed
  }
},
```

`knownFailure()` only wraps `cause` for Parade to recognize. It does not change the meaning of the underlying error.

Parade never infers this classification from an error class, message, or status code. Only application code that proves no side effect committed can throw `knownFailure()`.

Every other thrown or rejected `execute` call settles `unknown`.

A repeated execution with the same capability, principal ID, idempotency key, and input fingerprint returns the recorded result. Reuse of that capability, principal ID, and idempotency key with a different validated input fingerprint returns a conflict as a `failed` result. The same idempotency key can identify separate executions under a different capability or principal. A concurrent duplicate waits for or receives the same recorded outcome, and stops waiting with `unknown` if its own signal aborts or `timeoutMs` elapses, because the original may still complete. It must not run `execute` again.

## Execution store

The store tracks execution identity, idempotency claims, input fingerprints, outcomes, and the result or error of each execution.

Its claim operation must prevent duplicate execution for the same operation under concurrency.

```ts
export type ExecutionClaim = {
  readonly capability: string;
  readonly principalId: string;
  readonly idempotencyKey: string;
  readonly inputFingerprint: string;
};

export type StoredExecution = ExecutionResult<unknown>;

export type ClaimResult =
  | { readonly status: "claimed"; readonly executionId: string }
  | { readonly status: "existing"; readonly outcome: Promise<StoredExecution> }
  | { readonly status: "conflict"; readonly executionId: string };

export type ExecutionStore = {
  claim(claim: ExecutionClaim): Promise<ClaimResult>;
  record(execution: StoredExecution): Promise<void>;
};

export function memoryStore(): ExecutionStore;
```

`ExecutionClaim`, `ClaimResult`, and `StoredExecution` are public only because custom stores must implement the contract. `claim()` atomically creates a claim, returns the outcome promise for an identical active or settled claim, or reports conflicting reuse.

`memoryStore()` keeps records in one process and loses them on a restart. Use it for development and tests. `postgresStore()` keeps them in a database that all your processes share.

### Postgres store

```ts
export function postgresStore(options: {
  readonly pool: {
    query(text: string, values: (string | null)[]): Promise<{ readonly rows: readonly unknown[] }>;
  };
}): ExecutionStore;
```

Create this table once, with your other migrations. Parade does not create it.

```sql
create table parade_executions (
  execution_id uuid primary key,
  capability text not null,
  principal_id text not null,
  idempotency_key text not null,
  input_hash text not null,
  status text check (
    status in ('succeeded', 'denied', 'rejected', 'failed', 'cancelled', 'unknown')
  ),
  value text,
  created_at timestamptz not null default now(),
  alive_until timestamptz not null,
  unique (capability, principal_id, idempotency_key)
);
```

Then pass a connection pool, such as the one from [`pg`](https://node-postgres.com):

```ts
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", console.error); // Without this, a dropped connection ends the process.
const parade = createParade({ store: postgresStore({ pool }) });
```

Parade has no dependency on `pg`. Any object with this `query` works, as long as each call goes to the primary server and is saved when it resolves. Do not pass a client that is inside a transaction: a rollback would delete the claim after the action has run.

**If Postgres can fail over to a replica, use synchronous replication.** With asynchronous replication, which is the default, the replica can miss the last claims. Repeating one of those requests runs its action a second time. `synchronous_commit = off` has the same risk when the server crashes.

- **Results are saved as JSON.** A repeated request gets that copy, so a `Date` arrives as text. If a result cannot be written as JSON, for example because it holds a `bigint`, the outcome is `unknown` even though the action ran. An error keeps its name and message.
- **The input is not saved**, only its SHA-256 hash. Results and error messages are saved as they are.
- **A short outage does not lose an outcome.** Parade tries to save it for about 30 seconds. After that the caller gets `unknown`.
- **If a process stops during an action**, nobody knows whether the action happened. A process says every 10 seconds that it is still running its actions. After 30 seconds without a sign, a repeated request resolves as `unknown`. Parade does not run the action again. If the process was only slow, it can still finish, and its outcome is then saved.
- **If `execute()` rejects** because the database cannot be reached, nothing has run. Repeat the request with the same key. Parade has then tried for about 15 seconds. If that returns `unknown` after a wait, the claim was saved although no answer arrived, and someone has to settle it by hand.
- **Changing what validation returns changes the request.** If a new version of your schema adds a default value, for example, a request from before the change resolves as `failed` when it is repeated, because its input is different now.
- **Rows are never deleted.** Delete old ones yourself, once nobody can still repeat those requests. A deleted key can run again.

To find the actions that someone has to check:

```sql
select * from parade_executions
where status = 'unknown' or (status is null and alive_until < now());
```

When you know what happened, save it, and repeated requests get your answer. `value` holds the result as JSON, or the error as `{"name": "...", "message": "..."}`:

```sql
update parade_executions set status = 'succeeded', value = '{"url": "https://registry.example.com/dates/2.0.1"}'
where execution_id = '...';
```

Parade does not provide a recovery worker for `parade.execute()`. A swarm records its actions in its own streams and does not use an `ExecutionStore` from the application.

## Swarms

A swarm runs agents in any number of worker processes. If a process dies, another one carries on from the last finished step.

```ts
const researcher = agent({
  name: "researcher",
  input: z.object({ topic: z.string() }),
  run: ({ topic }, task) => task.step("research", () => askModel(topic, task.signal)),
});

const lead = agent({
  name: "lead",
  input: z.object({ question: z.string() }),
  run: async ({ question }, task) => {
    const topics = await task.step("plan", () => planTopics(question));
    const notes = await task.delegate(
      researcher,
      topics.map((topic) => ({ topic })),
    );
    const report = await task.step("write", () => writeReport(notes));
    const sent = await task.act(sendEmail, { to: "team@example.com", body: report });
    return { report, sent: sent.status };
  },
});

const swarm = createSwarm({
  streams: ursulaStreams({ url: "http://127.0.0.1:4437", bucket: "research" }),
  agents: [lead, researcher],
});

// In each worker process:
const worker = swarm.work({ concurrency: 20 });

// Anywhere:
const run = await swarm.start(lead, {
  runId: "question-42",
  input: { question: "..." },
  principalId: "user_1",
  budget: 200,
});
const outcome = await run.outcome();
```

### Agent and task

```ts
export function agent<Schema extends StandardSchemaV1, Result>(definition: {
  readonly name: string;
  readonly input: Schema;
  readonly run: (input: SchemaOutput<Schema>, task: Task) => Result | Promise<Result>;
  readonly needs?: (input: SchemaOutput<Schema>) => readonly string[];
}): Agent<SchemaInput<Schema>, Result>;

export type Task = {
  readonly id: string;
  readonly runId: string;
  readonly principalId: string;
  readonly signal: AbortSignal;
  step<Result>(
    name: string,
    work: () => Result | Promise<Result>,
    options?: { readonly cost?: number; readonly needs?: readonly string[] },
  ): Promise<Result>;
  act<Input, Result>(
    capability: Capability<Input, Result>,
    input: unknown,
  ): Promise<ExecutionResult<Result>>;
  delegate<Input, Result>(
    agent: Agent<Input, Result>,
    inputs: readonly Input[],
  ): Promise<TaskOutcome<Result>[]>;
};

export type TaskOutcome<Result> =
  | { readonly status: "succeeded"; readonly result: Result }
  | { readonly status: "failed"; readonly error: Error };
```

An agent is a name, an input schema, and a function that does one task. It holds no state between tasks.

Every call on `task` is a step. A finished step is saved, and a later attempt gets the saved result back instead of doing the step again. This asks four things of `run`:

- Make the same calls in the same order on every attempt. Put anything that can differ, such as a model call, the time, or a random number, inside `step`. If a saved step has another name than the one the agent asks for, the task settles as `failed` and the error names the step. Other differences are not noticed.
- Finish each step before the next one starts. Use `delegate` to do work in parallel.
- Return JSON from steps and from `run`. Other values arrive changed, or fail the task without another try.
- Put side effects in `act`. The function given to `step` can run more than once.

`step` does some work and saves the result. If it throws, the agent can catch the error and carry on, and the error then becomes part of the task's history. If the agent does not catch it, the task is tried again from that step. After three failed tries at the same step, the task settles as `failed`.

A step whose work cannot be done yet, for example because a model is too busy, can throw `tryLater(cause, { afterMs })`:

```ts
const answer = await task.step("ask", async () => {
  try {
    return await askModel(question, task.signal);
  } catch (error) {
    if (isTooBusy(error)) throw tryLater(error, { afterMs: 30_000 });
    throw error;
  }
});
```

The task then waits without a worker, and the step runs again. This is not a failure, and the step's cost goes back to the run's budget. A worker looks for such tasks at every sign of life, so the pause can be up to a quarter of `silentAfterMs` longer than `afterMs`, and more if every worker is full. Once the step has been put off for `forAtMostMs`, one hour unless given, it throws `cause`, and the agent can catch that like any other error. Parade never decides from an error that a step should be tried later. `tryLater()` has no effect outside a step's work: elsewhere it is an ordinary error.

`act` runs a capability with the same checks as `parade.execute()`. The principal is the run's, and the idempotency key is `runId/taskId/step`, which stays the same across attempts. It resolves with an `ExecutionResult`. The input reaches the capability as JSON, so a `Date` arrives as text. Input that is not JSON, or that the capability's schema does not accept, resolves as `failed`, so that an agent can correct it. A capability that requires approval asks the swarm's `approve`, and can wait for a person for as long as it takes. See [Approval in a swarm](#approval-in-a-swarm).

`delegate` creates one task per input and resolves when all of them have settled, in the order of the inputs. The worker is free for other tasks in the meantime.

`signal` aborts when the worker must stop, for example at the time limit.

### Recovery of an action

```ts
export type Recovery<Input, Result> =
  | "repeat"
  | ((
      input: Input,
      context: ExecutionContext,
    ) => { readonly result: Result } | undefined | Promise<{ readonly result: Result } | undefined>);
```

A worker can die after it called a service and before it recorded the answer. The outcome is also unknown when `execute` throws, or takes longer than `stepTimeoutMs`. A capability's `recover` says what a worker may do then:

- `"repeat"` runs `execute` again with the same key and the same input. Use it only if the service ignores a repeated `context.idempotencyKey`, or if repeating the action changes nothing.
- A function asks the service whether the action happened. It returns `{ result }` if it did, and `undefined` if there is no sign of it.
- Without `recover`, the outcome is `unknown`.

A repeat that does not succeed is reported as `unknown`, even with `knownFailure()`, because the first try may have gone through. Likewise, `undefined` leads to `unknown`, not to another attempt, because a slow request can still arrive after the service said no. Parade asks or repeats up to five times over about six seconds. `parade.execute()` does not use `recover`.

A repeat uses the yes that the action already got, and does not ask again. It makes no difference whether `approve` said yes at once or the answer came through `swarm.decide()`. The yes counts only for the input that was approved. If the schema now returns another input, the outcome stays `unknown`.

### Runs and workers

```ts
export function createSwarm(options: {
  readonly streams: Streams;
  readonly agents: readonly Agent<unknown, unknown>[];
  readonly approve?: SwarmApproveHandler;
  readonly limits?: Readonly<
    Record<string, number | { readonly calls?: number; readonly perSecond?: number }>
  >;
}): Swarm;

export type Swarm = {
  start<Input, Result>(
    agent: Agent<Input, Result>,
    request: {
      readonly runId: string;
      readonly input: Input;
      readonly principalId: string;
      readonly budget: number;
    },
  ): Promise<{
    outcome(options?: { readonly signal?: AbortSignal }): Promise<RunOutcome<Result>>;
  }>;
  decide(decision: SwarmDecision): Promise<{ readonly approved: boolean }>;
  setLimits(
    limits: Readonly<
      Record<string, number | { readonly calls?: number; readonly perSecond?: number }>
    >,
  ): Promise<void>;
  work(options?: {
    readonly concurrency?: number;
    readonly stepTimeoutMs?: number;
    readonly silentAfterMs?: number;
    readonly onError?: (error: unknown) => void;
  }): { stop(): Promise<void> };
};

export type RunOutcome<Result> = TaskOutcome<Result> & {
  readonly spent: number;
  readonly unknownActions: readonly string[];
};
```

`start` records a run. Starting the same run again with the same request starts nothing new, and its `outcome()` waits for the same result. The same `runId` with another request rejects. `runId` has 1 to 100 letters, digits, `-` or `_`. It is part of every idempotency key, so it must be unique for as long as the outside services remember their keys.

`budget` is a number above 0 that limits the whole run, including delegated tasks. A `step` costs 1 unless it sets `cost`, `act` costs 1 even if it waits for a person, and `delegate` costs 1 per input. The cost is taken before the step starts, and an attempt that repeats a step pays again. A task that cannot pay settles as `failed` at once, and the agent cannot catch this.

`unknownActions` lists the idempotency keys of actions that may or may not have happened. Someone has to check them, even if the run succeeded.

`work` starts a worker in this process. It takes tasks only for the agents it was given.

- `concurrency` is the number of tasks it runs at the same time. The default is 10.
- `stepTimeoutMs` stops a step that takes longer and counts as a failure. The default is 10 minutes. The limit also covers the agent's own code between two steps. It relies on `task.signal`: work in `step` that ignores the signal keeps running, but its result is dropped. An action that has begun runs to its end, and if it succeeds, that still counts.
- `silentAfterMs` is how long a worker may show no sign of life before others take its tasks. The default is 10 seconds. All workers should use the same value. With Ursula, keep it above 5 seconds, because a request that gets no answer is only repeated after 4. A task that loses ten workers at the same step settles as failed.
- `onError` hears about problems that the worker keeps retrying, such as an unreachable server. The default is `console.error`.

`stop()` takes no new tasks, hands the current ones back at their next step, and then resolves. While the stream server is unreachable, it keeps trying for a few minutes and then resolves without handing the tasks back. Ending the process at any point is safe too, and others take over after `silentAfterMs`.

`outcome()` rejects when `signal` aborts or the streams cannot be read for a minute. The run goes on either way.

### Shared limits

`limits` says how many tasks may do the same thing at once, over all runs and workers. An agent's `needs` says which places a task takes:

```ts
const coder = agent({
  name: "coder",
  input: z.object({ file: z.string(), change: z.string() }),
  needs: ({ file }) => [`file:${file}`],
  run: ({ file, change }, task) => editFile(file, change, task),
});

const swarm = createSwarm({ streams, agents: [coder], limits: { file: 1, checks: 5 } });
```

A place is the name of a limit, such as `checks`, or that name and a key, such as `file:src/a.ts`. Each key has places of its own, so `file: 1` lets one task at a time have each file. Keys must match exactly: `file:src` has nothing to do with `file:src/a.ts`.

- A task starts once it has all of its places. First come, first served.
- It keeps them until it settles, also while it waits for a person or for its helpers, and when its worker dies. A task that fails for good gives them back at once.
- Tasks take the limits in the order in which `limits` lists them. A helper may only need limits that come after those of every task that waits for it. Otherwise the delegating task settles as `failed`, because the two could wait for each other forever.
- `needs` is called once, where the task is created: in `start()` or `delegate()`. That swarm must have the limits that it names, or the call fails with `ParadeConfigurationError`.
- The size that is used first counts for every worker, until `setLimits()` changes it. A worker that starts with another one reports that to `onError`.

The name of a limit is a letter, and then at most 99 letters, digits, `-` or `_`. A number of tasks or calls is a whole number above 0, and `perSecond` any number above 0.

A limit with `calls`, `perSecond` or both is for single steps:

```ts
const swarm = createSwarm({
  streams,
  agents: [coder],
  limits: { file: 1, model: { calls: 20, perSecond: 5 } },
});

// In the agent's run():
const plan = await task.step("plan", () => askModel(change), { needs: ["model"] });
```

- `calls` is how many of these steps may run at once, and `perSecond` how many may start in a second, spread evenly. Both count over all runs and workers.
- A step has its place only while its work runs. It gives it back when the work returns, throws, or calls `tryLater()`.
- A step that waits for a place has not cost anything yet, and `stepTimeoutMs` does not run. It does take up one of its worker's `concurrency`.
- A step that is already saved returns its result without a place.
- Set `perSecond` a little below what the provider allows. A process that pauses can start calls late and closer together.
- A limit is for tasks or for steps, not both. An agent that needs a limit for calls, or a step that needs one for tasks, gets a `ParadeConfigurationError`. `act()` cannot need a limit.

A place says who may work, and does not stop work that has begun. A worker that was frozen can still be in the middle of a step when another one has taken over its task. Parade does not check what a task really touches.

`setLimits()` changes limits for all workers while they run:

```ts
await swarm.setLimits({ model: { calls: 5, perSecond: 1 } });
```

Any process can call it that has created the swarm with these limits. Limits that it does not name stay as they are, and one that it names is replaced as a whole: without `perSecond`, there is no limit per second any more. Whatever has a place keeps it, so a lower number holds once enough tasks or steps are done. The change stays until the next one, also when all workers restart. To change a number for good, change it in the code too. A limit for tasks cannot become one for steps, or the other way round.

Update every process that starts runs or works on them before you use limits. A worker of version 0.4.4 leaves such a run to others.

### Approval in a swarm

```ts
export type SwarmApproveHandler = (request: {
  readonly capability: string;
  readonly principalId: string;
  readonly input: unknown;
  readonly idempotencyKey: string;
  readonly approvalId: string;
}) => SwarmApprovalDecision | Promise<SwarmApprovalDecision>;

export type SwarmApprovalDecision =
  | { readonly approved: boolean; readonly evidence?: unknown }
  | { readonly pending: true; readonly expiresInMs?: number };

export type SwarmDecision = { readonly approvalId: string; readonly approved: boolean };
```

`approve` can answer at once, or send the question to a person and return `{ pending: true }`:

```ts
const swarm = createSwarm({
  streams,
  agents: [lead, checker],
  approve: async (request) => {
    await askInChat(request); // sends request.approvalId along
    return { pending: true, expiresInMs: 3 * 24 * 60 * 60 * 1000 };
  },
});

// Later, in any process, when the person has answered:
await swarm.decide({ approvalId, approved: true });
```

A pending task does not occupy a worker, and it survives the death of every worker.

- The first answer counts. `decide` returns the answer that counts, so a second person sees what the first one said. Calling it again after an error is safe.
- A yes counts only for the exact input that `approve` was shown. Authorization runs again after it. If a new version of the schema makes something else of the input while the question is open, the action resolves as `rejected`.
- Without an answer in `expiresInMs`, the action resolves as `rejected`. The default is one day. The limit applies once the wait is saved, right after `approve` returns. An answer that comes before that counts.
- `approve` can be called again with the same `approvalId`, when a worker dies before the wait is saved. Do not send the same question twice for one ID.
- Anyone who can call `decide` can approve. The application checks who the person is.

Without `approve`, actions that need approval are rejected. `createParade()` has no `pending`: its caller waits for the result, so there is nothing that could carry on later.

### Streams

```ts
export type Streams = {
  append(stream: string, events: readonly unknown[]): Promise<void>;
  read(stream: string, offset?: string): Promise<StreamBatch>;
  follow(stream: string, signal: AbortSignal): AsyncIterable<StreamBatch>;
  writer?(stream: string): StreamWriter;
};

export type StreamWriter = (events: readonly unknown[], offset?: string) => Promise<StreamBatch>;

export type StreamBatch = {
  readonly events: readonly unknown[];
  readonly offset: string;
};

export function memoryStreams(): Streams;
export function postgresStreams(options: PostgresOptions): Streams;
export function ursulaStreams(options: {
  readonly url: string;
  readonly bucket: string;
  readonly headers?: Readonly<Record<string, string>>;
}): Streams;
```

A swarm keeps its state in `streams`. `memoryStreams()` holds it in one process, for development and tests. `ursulaStreams()` holds it on an [Ursula](https://github.com/tonbo-io/ursula) server, tested with version 0.13. `postgresStreams()` holds it in Postgres. `bucket` has 4 to 64 lowercase letters, digits, `-` or `_`. Ursula has no login of its own, so put it behind a proxy or on a private network, and use `headers` for what the proxy expects. Anyone who can write to the bucket controls the swarm.

**Ursula's default configuration keeps everything in memory.** A server that restarts then comes back empty, and actions can happen twice. Set `path` under `[raft.wal]` to a folder on a disk that lasts, on every server.

Ursula allows 122 bytes for `bucket/stream`. Parade cuts a longer stream name and ends it with `.` and 32 hex digits of a hash, so the name on the server can differ from `task-<runId>-<taskId>`.

`postgresStreams()` needs two tables, which every process of the swarm shares:

```sql
create table parade_streams (
  name text primary key,
  length bigint not null
) with (fillfactor = 50);

create table parade_events (
  stream text not null,
  position bigint not null,
  events text not null,
  primary key (stream, position)
);
```

It takes the same `pool` as `postgresStore()`, and it needs the primary server, because workers have to see every write that has finished. Each append locks the stream's row in `parade_streams` until it is saved, which puts the writes in one order. It is one row in `parade_events`. One query per process looks for what is new in all the runs that the process follows: about 5 ms after something new, then less and less often, and once a second when all is quiet. So another process can take up to a second to see a line. Queries that fail are repeated for a minute, except after an error that another try cannot solve, such as a missing table. The tables have no separation between swarms, so give each swarm a schema of its own with `search_path`.

Parade never deletes a stream. Keep `runs` and `limits`, which all runs share. Once a run has ended and an operator has deleted all its streams, its `runId` can be used again. Wait a minute after the end, so that every process has seen it. The new run has the same idempotency keys. A stream in Postgres that is made again starts at a higher position than the old one had, so a process that still follows it misses nothing.

Another store needs one order per stream that all readers agree on, and reads that include every append that has finished. `writer` is optional. It appends and returns everything after `offset` in one call, which `ursulaStreams()` does with one request as long as nobody else writes to the stream. Without it, a swarm calls `append` and then `read`. `packages/ts/src/streams/streams.ts` states the full contract. `packages/ts/tests/streams.test.ts` checks all of it except that `follow` reconnects after a dead connection.

## Export boundary

The package exports:

```ts
export {
  agent,
  capability,
  createParade,
  createSwarm,
  knownFailure,
  tryLater,
  memoryStore,
  memoryStreams,
  postgresStreams,
  postgresStore,
  ursulaStreams,
};

export type {
  Agent,
  Capability,
  ClaimResult,
  ExecutionClaim,
  ExecutionContext,
  ExecutionEvidence,
  ExecutionRequest,
  ExecutionResult,
  ExecutionStore,
  PostgresOptions,
  Recovery,
  RunOutcome,
  RunRequest,
  StoredExecution,
  StreamBatch,
  Streams,
  Swarm,
  SwarmApprovalDecision,
  SwarmApproveHandler,
  SwarmDecision,
  SwarmOptions,
  Task,
  TaskOutcome,
  UrsulaOptions,
  Worker,
  WorkerOptions,
};
```

`ExecutionClaim`, `ClaimResult`, and `StoredExecution` are exported from the
package root because custom stores must implement the contract. The package
ships one public entry point; no framework adapters, implementation
internals, or additional convenience APIs are part of v0.

## Rust

The Rust crate `parade`, in `packages/rs`, follows the same rules and can share a swarm with TypeScript. It is not published. It needs a Tokio runtime.

```rust
let publish = Capability::builder("packages.publish")
    .authorize(|request: Request<Package>| async move { may_publish(&request.principal_id).await })
    .approval(|request| request.input.version.ends_with(".0.0"))
    .execute(|package: Package, context: Context| async move {
        Ok(registry::publish(&package, &context.idempotency_key).await?)
    })
    .recover_by_repeating()
    .build()?;

let releaser = Agent::new("releaser", move |package: Package, task: Task| {
    let publish = publish.clone();
    async move {
        let problem = task.step("test", || run_tests(&package)).await?;
        if problem.is_some() {
            return Ok(false);
        }
        let outcome = task.act(&publish, package).await?;
        Ok(outcome.result.is_ok())
    }
});

let swarm = Swarm::builder(Ursula::new("http://127.0.0.1:4437", "releases")?)
    .agent(&releaser)
    .approve(|request| async move {
        ask_in_chat(&request).await?; // sends request.approval_id along
        Ok(Decision::Pending)
    })
    .build()?;

let worker = swarm.work(WorkerOptions::default())?;
let run = swarm.start(&releaser, RunRequest { run_id, input, principal_id, budget: 200.0 }).await?;
swarm.decide(&approval_id, Approved::Yes).await?;
let outcome = run.outcome().await?;
```

`Parade::builder().store(Store::postgres(pool)).build()?` runs single actions, as `createParade()` does. `pool` is a `PgPool` from `sqlx` 0.9, and the crate needs the feature `postgres`. The table is the one of `postgresStore()`, and both languages can share it. Without `store`, requests are kept in memory. What differs from TypeScript:

- Types take the place of the input schema.
- An error that `execute` returns through `?` is `unknown`. `ActionError::known(error)` states that the action did not happen, as `knownFailure()` does. A panic is `unknown`.
- There is no `signal`. When an attempt ends early, its agent is dropped at the next `await`. An action that has begun always runs to its end, in a Tokio task of its own, and is recorded.
- `Store` cannot be implemented by the application. `Store::memory()` and `Store::postgres(pool)` are the two that exist.
- Only the message of an error is kept, not its name.
- There is no `timeoutMs`. Use `tokio::time::timeout` inside `execute`.
- `Streams` cannot be implemented by the application. `Streams::memory()`, `Streams::postgres(pool)` and `Ursula` are the ones that exist.
- `task.step_with_cost(name, cost, work)` takes the place of the `cost` option.
- A step returns `TryLater::new(cause, after)` as its error in place of throwing `tryLater()`. `.for_at_most(limit)` sets the limit.
- `Swarm::builder(streams).limit(name, places)` adds one shared limit, and `Agent::new(name, run).needs(|input| …)` says what its tasks take.
- `.call_limit(name, calls)` and `.calls_per_second(name, calls)` add a limit for steps, and `task.step_with(name, StepOptions { needs, ..StepOptions::default() }, work)` needs one.
- `swarm.set_limit(name, places)` and `swarm.set_call_limit(name, calls, per_second)` take the place of `setLimits()`.
- To share a swarm, both languages must use the same agent names, capability names, and JSON.
