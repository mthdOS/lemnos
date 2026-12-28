# Lemnos

## One-sentence definition

Lemnos is a library that validates, authorizes, approves, and runs the application actions agents request, at most once per request.

## Problem

Applications already contain domain functions such as `refundPayment()`, `cancelBooking()`, `sendEmail()`, `replaceComponent()`, and `publishDesign()`.

When agents can call those functions, each caller has to handle identity, input validation, authorization, human approval, idempotency, cancellation, timeouts, side effects that may or may not have happened, and a record of what ran. Teams that rewrite those checks for every tool end up with checks that differ or are missing.

Lemnos puts those checks in one place, between the request and the function that runs. It is not an agent framework, workflow engine, tool framework, integration platform, or generic orchestration system.

## Mental model

```text
agent/framework/direct caller
        ↓ proposes action
      Lemnos
        ↓ checks, then runs
application capability
        ↓
application/external system
```

Agent frameworks decide what to do. Application code defines what an action means. Lemnos enforces the application's authorization and approval decisions, runs the action, and records what happened.

## Target user

Lemnos serves a backend or product engineer who lets agents write data or call outside services from an existing application.

The typical environment has:

- a TypeScript backend
- existing domain functions
- existing authentication and authorization
- one or more agent, MCP, or automation callers
- more than one tool that needs the same checks

## Core use cases

1. **Product-state mutation:** An agent requests a booking cancellation. Lemnos validates the request, identifies the caller, authorizes the action, and records the outcome before application code changes the booking.
2. **External side effect:** An agent requests an email send or deployment. Lemnos validates and authorizes the request before application code calls the external provider.
3. **High-risk action:** A refund above a defined amount requires human approval. Lemnos obtains a valid decision before the refund function runs.
4. **Repeated or retried action:** A caller retries a cancellation after losing its response. The same idempotency key resolves to one intended operation instead of issuing another cancellation.
5. **Ambiguous remote outcome:** A deployment request times out after the remote service may have accepted it. Lemnos records `unknown`, because a retry could deploy twice.

## What belongs in Lemnos v0

Lemnos v0 provides only these concerns:

- capability definition
- input validation
- principal identity
- authorization hook
- approval
- execution
- idempotency
- cancellation
- timeout
- explicit execution outcome
- an `unknown` outcome for actions that may have happened
- evidence for each execution: its IDs and an input fingerprint
- a store interface
- an in-memory store

## Explicit non-goals

Lemnos v0 does not provide:

- LLM or model providers. An agent framework or application owns model calls.
- Agent loops, planning, or reasoning. The caller owns decisions about what to request.
- Workflow orchestration, task runtime, retry orchestration, scheduling, or distributed workflow recovery. A workflow system owns sequencing and recovery policy.
- MCP server or runtime implementation, tool registries, integration catalogs, or framework-specific adapters. Callers adapt their framework to Lemnos.
- Sessions, conversation state, event sourcing, a general event bus, or an artifact system. The host application owns those data models.
- A hosted control plane or observability framework. The application owns deployment and observability.
- An identity provider or authorization system. The application supplies identity and authorization decisions.
- Python or Go feature parity. TypeScript is the v0 implementation target. Python and Go come later and do not expand this API.

## Product test

Replacing OpenAI Agents SDK with LangGraph, MCP, a cron job, or direct application code must not require changing the capability or its execution semantics.

If Lemnos adds more concepts than the checks it replaces, the design has failed.
