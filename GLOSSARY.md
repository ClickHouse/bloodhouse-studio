# Bloodhouse Studio Domain Glossary

Canonical ubiquitous language for Bloodhouse Studio. Pure domain definitions only (no implementation details). Every Blood type, API route, MCP tool, SQL schema object, and UI label uses these exact terms.

- **Engine:** A connected analytical or transactional database instance (currently PostgreSQL or ClickHouse) that executes SQL and owns its own saved-query catalog.
- **Service:** A saved, named database connection configuration (engine, host, port, credentials, and database) that users can switch between in Studio, each with its own independent schema catalog and query tabs.
- **Saved Query:** A named, versioned, parameterized SQL statement persisted directly inside its target Engine and published as a callable HTTP endpoint and MCP tool.
- **Parameter Spec:** The declared name, logical data type, required flag, and optional default value for one bindable input to a Saved Query.
- **Query Execution:** A single invocation of a Saved Query (or ad-hoc Studio statement) against an Engine with bound parameter values and an authenticated Principal.
- **Result:** The rows returned by one Query Execution in Studio. It belongs to one query tab and is discarded when that tab no longer needs it.
- **Released Result:** A Result whose stored rows were removed to free space. Its tab keeps the last viewed page until the query is run again.
- **Principal:** The verified caller identity (subject, roles, and claims) derived from an external Identity Provider token, used for authorization and trusted system query parameters.
- **Access Policy:** The authorization rule attached to a Saved Query specifying which Principals may execute or modify it.
- **Catalog:** The collection of Saved Queries and live table/column metadata exposed by an Engine.
- **Key Envelope:** A post-quantum key-encapsulated (`ML-KEM`) wrapper protecting a 256-bit symmetric Data Encryption Key (`AES-256-GCM`) bound to explicit record metadata (AAD).
- **Query Signature:** A post-quantum detached digital signature (`ML-DSA`) stored alongside each Saved Query revision and verified before execution to prevent unauthorized database-side SQL tampering.
- **Studio:** The GPU-rendered Blood user interface where humans inspect schemas, author and test SQL, manage Saved Queries, and inspect published HTTP/MCP endpoints.
