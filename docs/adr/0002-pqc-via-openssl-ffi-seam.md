# ADR 0002: Post-Quantum Cryptography via Audited OpenSSL 4.1 FFI Seam

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Bloodhouse Studio requires Post-Quantum Cryptography (NIST FIPS 203/204/205) across transport, at-rest secrets, query integrity, and session/MCP capability tokens. Blood `0.0.23` provides 256-bit symmetric primitives (`AES-256-GCM`, `BLAKE3`, `Argon2id`, `std.crypto.Wipe`), but does not ship native `ML-KEM` or `ML-DSA` and explicitly marks its built-in crypto/TLS modules as unaudited and unsuitable for production. The target host already provides audited OpenSSL 4.1.1 with native `X25519MLKEM768`, `ML-KEM-512/768/1024`, `ML-DSA-44/65/87`, and `SLH-DSA`.

## Decision

Isolate all asymmetric, TLS, and post-quantum cryptography inside `pkg/pqc` behind a Blood `service PqcCrypto` seam (`@derive(abi.C)` `extern service` calling OpenSSL 4.1 `libcrypto`/`libssl`) with Blood `linear struct` key handles that wipe memory via `std.crypto.Wipe` on consumption:
- **Defaults (NIST Level 3, configurable to Level 5):**
  - Transport: Hybrid TLS 1.3 `X25519MLKEM768` (fallback `SecP256r1MLKEM768`).
  - At-rest Key Envelopes: `ML-KEM-768` + `AES-256-GCM` with record-bound AAD.
  - Integrity & tokens: `ML-DSA-65` Query Signatures and short-lived Bloodhouse Studio capability tokens.
  - External OIDC JWKS verification: OpenSSL 4.1 supporting `RS256`, `ES256`, `Ed25519`, and `ML-DSA-65`.
- Provide a deterministic `PqcCrypto.Test` layer for fast unit tests and `pkg/verify` checks.
- Track the OpenSSL C FFI boundary in `.project/convert-to-blood.md` so it can be replaced with a single layer swap once audited pure-Blood PQC/TLS implementations exist.

## Alternatives Considered

1. **Hand-rolled pure-Blood `ML-KEM` / `ML-DSA`:** Rejected because unverified custom lattice implementations risk side-channel and correctness vulnerabilities.
2. **Blood `0.0.23` built-in `pkg/tls` + `pkg/jwt` only:** Rejected because they lack PQC (`ML-KEM`/`ML-DSA`) and are marked unaudited pre-alpha.

## Consequences

- Audited NIST PQC security from day one without leaking OpenSSL types outside `pkg/pqc`.
- Native builds link against system OpenSSL 4.1 (`libcrypto`, `libssl`); browser Studio WASM relies on browser-native `X25519MLKEM768` TLS 1.3.
- Future conversion to 100% pure Blood requires replacing only the `PqcCrypto.OpenSsl` layer.
