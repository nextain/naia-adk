[한국어](pqc-security-policy.md) | [English](pqc-security-policy.en.md)

# PQC-First Development Security Policy

## Purpose and Scope

- Prioritize Post-Quantum Cryptography (PQC) for new development and changes to existing security-sensitive features.
- AI coding and review agents follow this policy across design, implementation, code review, and testing.
- Bulk migration of existing systems is not required. Adopt PQC incrementally while preserving service availability and compatibility.
- Canonical rule entry: `.agents/context/agents-rules.json` (`conventions.pqc_security_policy`)

## Core Development Principles

1. **Key Exchange**: Prioritize NIST FIPS 203 `ML-KEM`. Prefer standardized, vetted hybrid key exchange such as `X25519 + ML-KEM` in TLS and transport protocols.
2. **Digital Signatures**: Evaluate NIST FIPS 204 `ML-DSA` first for new internal protocols, agent authentication, and update signing. Where compatibility with existing ecosystems is required, support dual/hybrid signing alongside classical signatures.
3. **Symmetric Encryption and At-Rest Data (HNDL Protection)**: Prefer vetted Authenticated Encryption with Associated Data (AEAD) such as `AES-256-GCM`, strictly following algorithm invariants such as never reusing keys and nonces. Protect long-term backups and database storage against Harvest Now, Decrypt Later (HNDL) threats using `AES-256-GCM` and key rotation.
4. **Implementation**: Never roll your own cryptographic algorithms or protocols. Use actively maintained, vetted cryptographic libraries and standard protocols.
5. **Crypto Agility**: Design systems so algorithms and key-management policies can be swapped cleanly. Do not hardcode cryptographic algorithms across application logic. Include explicit `alg` and version fields in new internal protocols, tokens, and signature formats. Reject arbitrary algorithm negotiation and protocol downgrades.
6. **Defaults**: Do not default to classical `RSA/ECC`-only schemes out of habit in new systems. Check actual library and infrastructure PQC support before selecting defaults.

## Exceptions and Compatibility

- When external APIs, certificates, operating systems, browsers, or deployment platforms do not support PQC, established secure classical standards are permitted.
- Every exception must document its **reason, scope, and future migration trigger**.
- Never disable authentication or encryption for compatibility.
- Changes to existing systems occur only within an explicitly approved scope. Do not modify unrelated existing code solely on the basis of this policy.

## Ecosystem Support Reference and Incremental Adoption Examples

Verify actual runtime and infrastructure capabilities in the target environment before applying exceptions:

| Layer | Typical Support Status Example | Recommended Approach and Migration Trigger |
|---|---|---|
| Edge / Frontend TLS termination (modern reverse proxies, Go 1.24+, modern browsers) | `X25519 + ML-KEM` hybrid supported | Enable by default and verify the negotiated group |
| Runtimes / managed gateways without default PQC key exchange (e.g., default OpenSSL 3.0 builds or legacy managed proxies) | `ML-KEM` not enabled by default | Record an exception (standard TLS 1.3 + PQC-capable frontend TLS termination); migrate when runtime/platform GA support lands |
| Browser WebCrypto and standard JWT libraries | `ML-DSA` standards and library support still maturing | Include `alg`/version fields now (crypto agility); transition to dual signing once standard GA support is available |

## AI Agent Verification Rules

- **Verify before implementing**: Check actual library versions, supported algorithms, and protocol compatibility before writing code. Never guess support.
- **Test security behavior after implementing**: Verify the actual negotiated algorithm, normal communication, authentication failure handling, tamper rejection, and downgrade resistance.
- **Report key exchange and signatures separately**: Distinguish **PQC key exchange** from **PQC digital signatures** in status reports. Never claim a system is fully PQC-protected when only key exchange uses PQC.
- **Disclose gaps and exceptions**: Explicitly list unsupported components, active exceptions, and any unverified areas.
- **Never expose secrets**: Do not place private keys, shared secrets, or authentication tokens in source code, logs, or AI context.

## Policy Limitations

PQC mitigates known quantum-computer attacks, but it does not guarantee absolute security against all future AI-assisted cryptanalysis or the collapse of computational hardness assumptions. At this stage, this policy focuses on setting practical defaults for new development; building separate information-theoretic security systems is out of scope.
