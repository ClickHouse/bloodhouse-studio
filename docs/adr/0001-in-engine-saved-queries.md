# ADR 0001: Store Saved Queries Inside Target Database Engines

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Bloodhouse Studio publishes named, versioned, parameterized SQL queries over PostgreSQL and ClickHouse as REST endpoints and MCP tools. Storing query definitions in a separate metadata database (such as an embedded SQLite file or third Postgres instance) adds operational state to deploy, back up, and keep in sync with the database schemas those queries depend on.

## Decision

Each connected Engine owns its own `_bloodhouse_studio.saved_queries` catalog table created idempotently on bootstrap:
- **PostgreSQL:** `_bloodhouse_studio.saved_queries` (primary key `(name, version)` with current-version lookup and `LISTEN/NOTIFY` cache invalidation).
- **ClickHouse:** `_bloodhouse_studio.saved_queries` using `ENGINE = ReplacingMergeTree(version) ORDER BY (name)`.

Every saved revision includes its canonical parameter specs, access policy, metadata, and a detached `ML-DSA-65` Query Signature verified by Bloodhouse Studio before execution. Optional materialization into native DB `VIEW`s or SQL functions is deferred as an opt-in per-query flag.

## Alternatives Considered

1. **Separate metadata DB (SQLite / dedicated Postgres):** Rejected because it adds another stateful datastore to operate and breaks engine self-containment.
2. **Mandatory native DB `VIEW`s / SQL functions only:** Rejected because Postgres views cannot take arbitrary typed parameters cleanly and ClickHouse/Postgres DDL semantics differ too much to carry full policy, OpenAPI metadata, and PQC signatures cleanly.

## Consequences

- Zero external metadata database required to run Bloodhouse Studio.
- Direct database tampering against `_bloodhouse_studio.saved_queries` is caught before execution via `ML-DSA-65` signature verification.
- Cross-engine catalog queries simply merge each connected Engine's `_bloodhouse_studio.saved_queries` in memory.
