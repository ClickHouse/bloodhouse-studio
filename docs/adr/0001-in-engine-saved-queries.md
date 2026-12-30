# ADR 0001: Store Saved Queries Inside Target Database Engines

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

BloodBaas publishes named, versioned, parameterized SQL queries over PostgreSQL and ClickHouse as REST endpoints and MCP tools. Storing query definitions in a separate metadata database (such as an embedded SQLite file or third Postgres instance) adds operational state to deploy, back up, and keep in sync with the database schemas those queries depend on.

## Decision

Each connected Engine owns its own `_bloodbaas.saved_queries` catalog table created idempotently on bootstrap:
- **PostgreSQL:** `_bloodbaas.saved_queries` (primary key `(name, version)` with current-version lookup and `LISTEN/NOTIFY` cache invalidation).
- **ClickHouse:** `_bloodbaas.saved_queries` using `ENGINE = ReplacingMergeTree(version) ORDER BY (name)`.

Every saved revision includes its canonical parameter specs, access policy, metadata, and a detached `ML-DSA-65` Query Signature verified by BloodBaas before execution. Optional materialization into native DB `VIEW`s or SQL functions is deferred as an opt-in per-query flag.

## Alternatives Considered

1. **Separate metadata DB (SQLite / dedicated Postgres):** Rejected because it adds another stateful datastore to operate and breaks engine self-containment.
2. **Mandatory native DB `VIEW`s / SQL functions only:** Rejected because Postgres views cannot take arbitrary typed parameters cleanly and ClickHouse/Postgres DDL semantics differ too much to carry full policy, OpenAPI metadata, and PQC signatures cleanly.

## Consequences

- Zero external metadata database required to run BloodBaas.
- Direct database tampering against `_bloodbaas.saved_queries` is caught before execution via `ML-DSA-65` signature verification.
- Cross-engine catalog queries simply merge each connected Engine's `_bloodbaas.saved_queries` in memory.
