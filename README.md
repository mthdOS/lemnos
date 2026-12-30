<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-dark.svg">
  <img src="https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/header-light.svg" alt="Parade, the agent framework by Method Computer. Beside it, four servers share one job. Each has a quarter of a disc, with a small robot on it.">
</picture>
<br><br>

**Parade runs TypeScript agents across workers on your own infrastructure.**

An agent can delegate work, wait for results and take actions on behalf of a user. Parade records completed steps, enforces a shared budget and lets another worker pick up an interrupted task.

[Quickstart](https://parade.method.computer/quickstart) · [How it works](https://parade.method.computer/how-it-works) · [API reference](https://parade.method.computer/swarms-api) · [Examples](https://github.com/mthdOS/parade/tree/main/packages/ts/examples)

```sh
npm install @mthd/parade
```

Requires Node.js 22 or later. You choose the model client, tools and storage.

## Can we ship the Express 5 upgrade?

**Two services are ready to stage. Downloads needs a handler change.** Its tests got HTTP 200 from both versions, but the new handler lost the file key.

The [migration example](https://github.com/mthdOS/parade/blob/main/packages/ts/examples/rollout.mjs) runs Express 4 and 5 on localhost. A lead agent delegates one task per service. Each task sends the same requests to both versions, compares status codes and bodies, and writes a candidate route file only if every response matches.

| Request | Express 4 | Express 5 before repair |
| --- | --- | --- |
| `/orders/42` | `200 42` | `200 42` |
| `/` | `200 shop` | `404 not found` |
| `/files/manual.pdf` | `200 manual.pdf` | `200 missing key` |

Orders passes on the first attempt. The storefront task fixes the 404 by changing `/*splat` to `/{*splat}` so the [wildcard includes the root path](https://expressjs.com/en/guide/migrating-5/#path-route-matching-syntax). It reruns the tests against Express 5 and stages the repaired route.

The downloads handler reads `req.params[0]`. [Express 5 returns an array under the wildcard’s name](https://expressjs.com/en/guide/migrating-5/#reqparams). A route rewrite alone cannot fix the handler, so the agent leaves it for review.

### What happens if a worker dies?

The example can kill a worker after Express 5 replies, before Parade saves the result. A second process reads the run from Postgres. It reuses the Express 4 responses and repeats the interrupted check.

![Worker one saves its baseline and dies during the candidate check. Worker two reuses the baseline and repeats only the candidate check.](https://raw.githubusercontent.com/mthdOS/parade/main/apps/docs/recovery.svg)

| Measured work | Normal run | After worker loss |
| --- | ---: | ---: |
| Express 4 test suites | 3 | 3 |
| Express 5 test suites | 4 | 5 |
| Route files staged | 2 | 2 |
| Budget spent | 12 | 13 |

One budget unit covers one delegated task, one test suite attempt or one staging action. The normal run spent three units on delegation, seven on tests and two on writes. Both runs produced the same two files. These are three small service fixtures with real HTTP requests and deterministic rewrites. No model or hosted CI account is required.

### Run it

From [`packages/ts/examples`](https://github.com/mthdOS/parade/tree/main/packages/ts/examples) in a checkout of Parade, use Node.js 22.18 or later. The example installs both Express versions locally.

```sh
npm install
node rollout.mjs --out candidates
```

```text
storefront: GET /: 200 shop -> 404 not found | staged /{*splat}
orders: staged /orders{/:id}
downloads: GET /files/manual.pdf: 200 manual.pdf -> 200 missing key | review
Baselines: 3 | Candidates: 4 | Budget: 12/20
```

Inspect `candidates/orders.json`, `candidates/storefront.json` and the sequence of checks in `candidates/events`. Use a fresh directory for each run. To [reproduce the crash](https://github.com/mthdOS/parade/tree/main/packages/ts/examples#interrupt-an-express-upgrade), run `node rollout.mjs --crash` with `PARADE_POSTGRES_URL` set to a disposable database.

## Where Parade fits

### Delegate one task per service

The lead receives the service configurations. Its worker becomes available while the checks run. The results come back in input order, even when workers finish out of order.

```js
const lead = agent({
  name: "lead",
  input: z.array(spec),
  run: (apps, task) => task.delegate(check, apps),
});
```

### Retry a test without rebuilding its baseline

These excerpts come from the [checker agent](https://github.com/mthdOS/parade/blob/main/packages/ts/examples/express/agents.mjs). The worker starts the function again after a crash. Each completed step returns its saved result.

```js
const before = await task.step("baseline", () => measure(4, app, app.route));
```

After a crash, the worker retries the same candidate. After a repair, the agent changes the step name so Parade runs the tests against the new route.

```js
const after = await task.step(`candidate-${attempt}`, () => measure(5, app, route), {
  needs: ["ci"],
});
```

### Share capacity across workers

Only the candidate check requests a `ci` slot. Two such checks may run at once across the swarm, even if more workers join. Baseline checks can proceed independently.

```js
const swarm = createSwarm({
  agents: [lead, check],
  streams,
  limits: { ci: { calls: 2 } },
});
```

For example, ten workers with four task slots each can process up to 40 tasks while sharing two CI slots. Adding workers increases capacity for other steps without increasing the [shared limit](https://parade.method.computer/write-an-agent#limit-calls-to-a-model). The [run budget](https://parade.method.computer/run-workers#set-a-budget) bounds total work across all delegated tasks and retries.

### Separate checks from writes

The checker stages a passing route through `task.act()`.

```js
const result = await task.act(stage, { service: app.service, route });
if (result.status !== "succeeded") throw result.error;
```

The [capability](https://parade.method.computer/write-an-action) restricts writes to the platform principal. Repeating this write is safe because it replaces the same file with the same bytes in a directory dedicated to this run.

Opening a pull request is different. The Git host may have accepted it before the worker lost the response. [Look up the original request](https://parade.method.computer/crashes) before opening another. For a release that needs human sign-off, [pause for approval](https://parade.method.computer/ask-a-person#ask-from-a-swarm) without holding a worker.

## More examples

- [Repair and test a code change](https://parade.method.computer/quickstart) before requesting approval to release.
- [Recover a backfill](https://github.com/mthdOS/parade/tree/main/packages/ts/examples#2-recover-a-backfill) after a worker dies during a write.
- [Investigate an incident](https://github.com/mthdOS/parade/tree/main/packages/ts/examples#3-investigate-an-incident) by delegating new questions as evidence arrives.
- [Prepare a deployment](https://parade.method.computer/checklist) with durable storage, access controls and recovery tests.

To work on Parade itself, see the [development guide](https://github.com/mthdOS/parade/blob/main/docs/playbooks/development.md).

## License

[FSL-1.1-ALv2](https://github.com/mthdOS/parade/blob/main/LICENSE). You can use Parade in your own products, including commercial ones, but not to build a competing product. Each version becomes Apache 2.0 two years after its release.
