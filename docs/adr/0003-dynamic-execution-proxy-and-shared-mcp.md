# ADR 0003: Dynamic Execution Proxy Sharing One Path Across REST and MCP

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Users and AI agents need Saved Queries to become callable REST endpoints and MCP tools immediately upon saving, without code generation, redeployment, or diverging authorization/parameter logic between HTTP and MCP.

## Decision

Bloodhouse Studio runs as a single compiled Blood binary with two planes sharing one pure domain execution function (`ExecuteSavedQuery`):
- **Control Plane:** `/api/v1/queries`, `/api/v1/schema/{engine}`, `/api/v1/queries/explain`, `/api/v1/openapi.json`, and matching MCP catalog tools (`introspect_schema`, `validate_query`, `save_query`).
- **Data Plane (Execution Proxy):** `GET`/`POST /q/{engine}/{name}` (plus `/q/{engine}/{name}/v/{version}`) and dynamic MCP `tools/call` tools generated from every Saved Query's `ParamSpec` list.
- Saved Queries are cached in an in-memory `std.SecureMap` keyed by `(engine, name, version)`. `ML-DSA-65` Query Signatures are verified on cache load so hot execution requests pay zero signature verification overhead while rejecting tampered DB rows.

## Alternatives Considered

1. **Compile-and-redeploy per saved query:** Rejected because it breaks instant interactive authoring from Studio and agents.
2. **Separate REST and MCP query handlers:** Rejected because duplicate policy, parameter coercion, and SQL binding paths invite security drift.

## Consequences

- Sub-millisecond proxy dispatch with instant query publishing.
- Every security invariant (PQC signature check, `AccessPolicy`, typed `ParamSpec` validation, `:_auth_*` system param injection, parameterized SQL) is enforced in one place for both REST and MCP.
- Static binary export (`bloodhouse-studio export`) remains easy to add later if immutable edge binaries are ever needed.
