# Product

## Register

brand

## Platform

web

## Users

Backend and product engineers adding autonomous or agent-requested writes and
external effects to an existing TypeScript application. They need to
understand the execution contract, install the package, and govern one
capability end to end: validation, authorization, approval, idempotency, and
explicit outcomes.

## Product Purpose

Explain that Lemnos is a library that checks, approves, and runs the actions
agents request, and take a reader from installation through the frozen v0 API.

## Positioning

Lemnos gives application developers one function that runs a capability for
agents, MCP tools, workflows, or direct application code. It works with any
framework. It is not an agent framework, workflow engine, or hosted platform.

Lemnos v0 is TypeScript-only and pre-1.0. It ships no model providers, no agent
loop, no tool registry, no CLI, and no integration catalog. Python and Go are
planned for later and do not expand the v0 API.

## Conversion & proof

- Primary and secondary CTA: read the getting-started guide, then define one
  capability.
- The line a visitor remembers after 10 seconds: an agent asked for this
  action, and it ran at most once.
- What a reader should come to believe, in order: Lemnos is a library. Every
  request takes the same path. Lemnos reports `unknown` when it cannot tell what
  happened. The public API is small and frozen.
- Proof on hand: `docs/api.md`, `docs/invariants.md`, and the package test
  suite in `packages/ts/tests`.

## Brand Personality

Precise and quiet. The documentation should read like a technical notebook.

## Anti-references

Avoid dashboard chrome, oversized SaaS marketing sections, decorative card
grids, and documentation themes that obscure the reading flow. Agentation is
the explicit visual and interaction reference.

## Design Principles

- Put readable, copyable technical content first.
- Show real code and types before describing them.
- Keep navigation compact and predictable.
- Use the same visual style on every page.
- Use interaction only where it removes friction.

## Accessibility & Inclusion

Support keyboard navigation, visible focus, semantic landmarks, readable
contrast, responsive layouts, and reduced-motion preferences.
