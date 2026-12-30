# Architecture Decision Records (ADRs)

Record an ADR here (`NNNN-<slug>.md`) only when a decision is:
1. Hard to reverse later.
2. Surprising to a future engineer without context.
3. The result of a real tradeoff among genuine alternatives.

## Index

- [0001-in-engine-saved-queries.md](0001-in-engine-saved-queries.md) — Store Saved Queries inside PostgreSQL and ClickHouse `_bloodhouse_studio.saved_queries` (no separate metadata DB).
- [0002-pqc-via-openssl-ffi-seam.md](0002-pqc-via-openssl-ffi-seam.md) — Post-Quantum Cryptography (NIST Level 3 defaults) via audited OpenSSL 4.1 behind Blood `service PqcCrypto` seam.
- [0003-dynamic-execution-proxy-and-shared-mcp.md](0003-dynamic-execution-proxy-and-shared-mcp.md) — Compiled Blood dynamic execution proxy sharing one pipeline across REST `/q/{engine}/{name}` and MCP `tools/call`.
- [0004-blood-ui-web-gpu-canvas.md](0004-blood-ui-web-gpu-canvas.md) — Zero-React GPU-rendered Blood Studio via `pkg/ui` + `pkg/ui/web` (WASM32 -> WebGPU/WebGL2 + native desktop reuse).
- [0005-disk-backed-query-results.md](0005-disk-backed-query-results.md) — Stream ClickHouse results to temporary Arrow files in Studio Desktop and page from disk.
- [0006-disk-backed-results-on-the-web.md](0006-disk-backed-results-on-the-web.md) — Stream results through the server into the browser's private storage, handled by a Blood web worker.
