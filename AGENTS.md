# Bloodhouse Studio Workspace Rules

This project runs on a **Coordinator + Worker** model backed by the shared `.project/` store (inspired by Grok Build Projects), combined with `pstack` rigor and `aihero` alignment/design workflows.

## Operating model

- **Root conversation = Coordinator.** The coordinator owns the goal, architecture/seams, `.project/notes.md`, `.project/tickets/` frontier, worker delegation, diff review (`code-review` + `interrogate`), integration, and final verification. Keep the coordinator free to steer instead of writing every implementation file inline.
- **Spawned subagents = Workers.** Spawn workers straight from the coordinator (flat hierarchy, no middle-management chains) — one worker per ready ticket, investigation, audit, or review. Give parallel code-writing workers isolated branches (`Workspace: "branch"` or `"share"`).
- **Shared project store (always read before acting):**
  - `.project/preferences.md` — standing project rules and rationales.
  - `.project/notes.md` — live tracker of in-progress, ready, blocked, and completed work.
  - `.project/tickets/` — vertical tracer-bullet tickets with explicit `Blocked by` edges.
  - `.project/workflows/` — repeatable project procedures (`spawn-worker.md`, `verify-blood-unit.md`).
  - `GLOSSARY.md` — canonical domain vocabulary (use these exact names in code, APIs, MCP tools, and docs).
  - `docs/adr/` — Architecture Decision Records for hard-to-reverse choices.

## Blood toolchain discipline

- Read `~/.blood/default/share/skill/SKILL.md` and `blood-best-practices` before writing or editing `.blood` files.
- Inner loop: `blood test`.
- Finish gate (required before any ticket is marked done): `blood check` + `blood lint` + `blood build` (plus live engine/UI verification where applicable).
- Never use React, Vue, or JS UI frameworks. The Studio UI is written in Blood (`pkg/ui` + `pkg/ui/web`) outputting GPU draw lists to WebGPU/WebGL2 (and optionally native desktop via `pkg/ui/app`).
- Local dev stack (PostgreSQL, ClickHouse, server, REST API, MCP, Studio UI): `scripts/dev-stack.sh start|stop|restart|status|logs` — see `.agents/skills/dev-stack/SKILL.md`.

## Enforcement table

| Rule | Enforced by |
|---|---|
| Type/ownership/effect safety | `blood check` + `blood lint` |
| Pure domain free of host I/O | Zero `needs { std.sys.* }` in `pkg/domain` (`blood check`) |
| Parameterized SQL only | `QueryEngine` boundary API + `std.Tape` property tests |
| Untrusted map keys HashDoS-safe | `std.SecureMap` in `pkg/auth` and `pkg/api` (`code-review`) |
| Every ticket verified on real surface | `.project/workflows/verify-blood-unit.md` + Coordinator review |
