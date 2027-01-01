# Parade

## One-sentence definition

Parade is a TypeScript framework for running agent swarms. It saves the result of every step, so that another machine can continue after a crash, and it checks the application's rules before an agent's action runs.

## Problem

Applications already contain domain functions such as `refundPayment()`, `cancelBooking()`, `sendEmail()`, `replaceComponent()`, and `publishDesign()`.

When agents can call those functions, each caller has to handle identity, input validation, authorization, human approval, idempotency, cancellation, timeouts, side effects that may or may not have happened, and a record of what ran. Teams that rewrite those checks for every tool end up with checks that differ or are missing.

Parade puts those checks in one place, between the request and the function that runs.

Running many agents at once adds a second set of problems: sharing tasks between machines, carrying on after one dies, stopping work that hangs, and limiting what a run may spend. Teams usually combine an agent framework, a queue, and a database, and then find that a retried task has sent the same email twice.

Parade handles both. It is not a model client, a tool registry, or an integration platform.

## Mental model

A **capability** is one action, with its checks. An **agent** is a role: the input it expects and the code that does one task. A **task** is one piece of work, whose finished steps are saved. A **run** is a tree of tasks that share one budget and act for one principal.

```text
agent/framework/direct caller
        ↓ proposes action
      Parade
        ↓ checks, then runs
application capability
        ↓
application/external system
```

The agent decides what to do. Application code defines what an action means. Parade enforces the application's authorization and approval decisions, runs the action, and records what happened.

## Target user

Parade serves a backend or product engineer who lets agents write data or call outside services from an existing application.

The typical environment has:

- a TypeScript or Rust backend
- existing domain functions
- existing authentication and authorization
- one or more agent, MCP, or automation callers
- more than one tool that needs the same checks

## Core use cases

1. **Product-state mutation:** An agent requests a booking cancellation. Parade validates the request and checks that the given principal may do it. Then application code changes the booking, and Parade records the outcome.
2. **External side effect:** An agent requests an email send or deployment. Parade validates and authorizes the request before application code calls the external provider.
3. **High-risk action:** A refund above a defined amount requires human approval. Parade obtains a valid decision before the refund function runs.
4. **Repeated or retried action:** A caller retries a cancellation after losing its response. The request has the same idempotency key, so the caller gets the recorded outcome and no second cancellation runs.
5. **Ambiguous remote outcome:** A deployment request times out after the remote service may have accepted it. Parade records `unknown`, because a retry could deploy twice.
6. **Swarm:** A lead agent splits a migration into 300 files and gives each to a worker agent. Machines come and go while it runs. The run finishes with every file done or listed as failed, and within its budget.

## What belongs in Parade v0

Parade v0 provides only these concerns:

- capability definition
- input validation
- principal identity
- authorization hook
- approval, which a task in a swarm can wait for without holding a worker
- execution
- idempotency
- cancellation
- timeout
- explicit execution outcome
- an `unknown` outcome for actions that may have happened
- evidence for each execution: its IDs and an input fingerprint
- a store interface
- a store in memory, and one in Postgres
- agents, tasks, and runs shared by any number of worker processes
- saved steps, so that another worker can carry on
- a time limit for each step and a budget for each run
- recovery of actions whose outcome was lost
- a stream interface, with implementations in memory, for Postgres and for Ursula

## Explicit non-goals

Parade v0 does not provide:

- LLM or model providers. An agent framework or application owns model calls.
- Prompts, model loops, planning, or reasoning. An agent is a function, and its author decides what happens inside.
- Timers, schedules, signals, or versioned workflows. Parade recovers agent tasks and is not a general workflow engine.
- A place where people answer approvals. The application asks them and passes the answer on.
- MCP server or runtime implementation, tool registries, integration catalogs, or framework-specific adapters. Callers adapt their framework to Parade.
- Sessions, conversation state, a general event bus, or an artifact system. The host application owns those data models.
- A hosted control plane or observability framework. The application owns deployment and observability.
- An identity provider or authorization system. The application supplies identity and authorization decisions.
- Python or Go packages. TypeScript and Rust are the v0 targets, and share one set of rules.

## Product test

Replacing OpenAI Agents SDK with LangGraph, MCP, a cron job, or direct application code must not require changing the capability or its execution semantics.

If Parade adds more concepts than the checks it replaces, the design has failed.

Temporary line that checks which jobs run.
