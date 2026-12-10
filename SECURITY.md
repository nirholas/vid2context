# Security policy

## Supported versions

vid2context is pre-1.0. Security fixes land on `main` and in the next release.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through GitHub: [open a private security advisory](https://github.com/nirholas/vid2context/security/advisories/new). Only the maintainers can see it.

Please include:

- what an attacker can do and under which conditions
- steps or a proof of concept to reproduce it
- the commit or version you tested

You should get a first reply within a week. Once a fix is ready, we'll publish an advisory and credit you unless you prefer to stay anonymous.

Threat model and hardening guide: [docs/security/threat-model.md](docs/security/threat-model.md).

## Scope

In scope, for example:

- leaking API keys or tokens (in logs, errors, health output or stored results)
- server-side request forgery or path traversal through video inputs
- reading local files beyond the media file the user asked for
- code execution through crafted media, captions or provider responses

Documented behaviour, not vulnerabilities:

- Keyless lanes (OVH AI Endpoints, Pollinations) send audio or text to those third-party hosts without an account. Set `VID2CONTEXT_KEYLESS=0` or use `VID2CONTEXT_POLICY=local-only` to keep everything on your machine.
- Rate limits or blocking by upstream platforms.

<!-- pq-crypto:start -->
## Cryptography and post-quantum readiness

Reviewed 2026-12-10 against NIST FIPS 203 (ML-KEM), FIPS 204 (ML-DSA) and FIPS 205 (SLH-DSA), NIST IR 8547 and NSA CNSA 2.0.

| Area | What this repository uses | Quantum status |
|---|---|---|
| Transport (Node.js) | TLS comes from the OpenSSL bundled with Node. `engines.node` is `^22.20.0 \|\| >=24.5.0`. The container image (`deploy/containers/Dockerfile`) runs `node:24.22.2-trixie-slim`; the root `Dockerfile` runs `node:22-slim` (22.20 or newer). No TLS verification is disabled in the source. | Node 22.20+ and 24.5+ bundle OpenSSL 3.5, which offers the hybrid X25519MLKEM768 key exchange (X25519 plus ML-KEM-768, FIPS 203) by default. Node 18 and 20 are end of life and bundle OpenSSL 3.0, which cannot negotiate it. |
| Transport (Python client) | `clients/python` uses Python's `ssl` module with the OpenSSL it was built against. | X25519MLKEM768 needs OpenSSL 3.5 or newer. Run the client on a Python linked against it (Debian trixie ships OpenSSL 3.5); a Python linked against OpenSSL 3.0 negotiates classical X25519 only. |
| Server tokens | `packages/mcp-http` issues OAuth access and refresh tokens, authorization codes, client secrets and CSRF tokens from `crypto.getRandomValues` (24 to 32 bytes), keys stored records by the SHA-256 digest of the id or token, compares secrets in constant time, requires PKCE S256, and hashes the owner password with scrypt (logN 14, r 8, p 1, random 16-byte salt). | Symmetric and hash based. SHA-256 and 256-bit tokens keep their margin against quantum search. |
| Webhook signatures | `packages/webhooks` signs deliveries with HMAC-SHA-256 per the Standard Webhooks specification. New secrets are `whsec_` plus 32 random bytes (256 bits); secrets created earlier carry 24 bytes and keep verifying. | Symmetric. HMAC-SHA-256 is not broken by Shor's algorithm; a 256-bit key keeps a 128-bit margin against Grover. |
| Cloud Tasks callbacks | `packages/jobs/src/cloud-tasks.ts` verifies Google-issued OIDC tokens (RS256, JWKS from Google, `alg` pinned to RS256, issuer, audience and expiry checked). This repository only verifies; Google signs. | Quantum-vulnerable (RSA). Only Google can change the algorithm, so there is nothing to co-sign here. |
| Chat bot interactions | `packages/bots/src/verify.ts` verifies Discord interaction signatures (Ed25519) and Slack signatures (HMAC-SHA-256). The Ed25519 signing code in `packages/bots/test/util.ts` is a test fixture. This repository only verifies; the platforms sign. | Ed25519 is quantum-vulnerable. Only Discord can change it. |
| Provider request signing | `providers/bilibili/src/wbi.ts` computes `w_rid = md5(query + mixinKey)`, the request signature Bilibili's player endpoints require. | MD5 is not a security control here: Bilibili's server checks this exact value, so it cannot change. It protects nothing this repository stores or trusts. |

Dates that apply: NIST IR 8547 (final, October 2026) deprecates quantum-vulnerable signatures and key establishment (RSA, ECDSA, EdDSA, ECDH) after 2030 and disallows them after 2035, and disallows 112-bit symmetric ciphers in 2030. CNSA 2.0 requires quantum-resistant algorithms in new US National Security System acquisitions from 2027-01-01. AES-256 and SHA-256 or stronger keep their security margin against quantum search.

Report a weakness in this section the same way as any other vulnerability. To re-run the scan: `node scripts/pq-scan.mjs <path-to-this-repo>` from [nirholas/three.ws](https://github.com/nirholas/three.ws).
<!-- pq-crypto:end -->
