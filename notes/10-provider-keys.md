# 10 — Provider Keys (BYOK)

## Purpose
Bring-Your-Own-Key: each org stores its own upstream provider API keys (OpenAI /
Anthropic) **encrypted at rest**. At request time the gateway decrypts the org's
key and uses it for the upstream call — the gateway never holds shared provider
credentials.

## Key files
- [src/lib/crypto.ts](../src/lib/crypto.ts) — AES-256-GCM encrypt/decrypt + preview
- [src/services/provider-keys.service.ts](../src/services/provider-keys.service.ts) — encrypt + Supabase IO
- [src/routes/provider-keys.route.ts](../src/routes/provider-keys.route.ts) — dashboard CRUD
- Migrations 003 (`provider_keys`), 008 (widen CHECK to add `anthropic`)

## Encryption
- **AES-256-GCM** with a 32-byte key from `ENCRYPTION_KEY` (64-char hex, validated
  at startup by `env.ts`).
- `encrypt(plaintext)` → `{ encrypted, iv, authTag }` (all hex); a fresh random
  12-byte IV per encryption.
- DB stores those three hex fields **plus** a non-sensitive `key_preview`
  (`makeKeyPreview` → e.g. `sk-...A8c2`) for UI display.
- `decrypt()` verifies the GCM auth tag (tamper-evident).

## Endpoints (Clerk session, `requireOrg`)
| Method | Path | Action |
|---|---|---|
| GET | `/provider-keys` | list keys (id, provider, `key_preview`, timestamps) — never the secret |
| POST | `/provider-keys` | upsert `{provider, apiKey}` (apiKey ≥20 chars) |
| DELETE | `/provider-keys/:provider` | delete; 404 if none |

`provider` is validated to `"openai" | "anthropic"` by Zod. Upsert conflict key is
`(clerk_org_id, provider)` — **one key per provider per org** (re-POST replaces).

## Decryption at request time (`getDecryptedProviderKey`)
Called by the proxy/fallback path:
```
SELECT encrypted_key, key_iv, key_auth_tag
  FROM provider_keys WHERE clerk_org_id = … AND provider = …
  → decrypt(...) → plaintext key   (or null if no row → preflight 400 / skip)
```
The plaintext key lives only in memory for the duration of the upstream call.

## Business rules / edge cases
- **Never log/return decrypted keys** — hard repo invariant. Routes return only
  `key_preview` + metadata.
- Missing key on the primary target → preflight **400 `missing_provider_key`**;
  on a fallback target → skip+log (chain continues).
- The `provider` CHECK constraint must be widened by a migration before a new
  provider's keys can be stored (003 → 008 added `anthropic`).
- Deleting a key is a hard `DELETE` (unlike gateway keys, which soft-revoke).
- `ENCRYPTION_KEY` is load-bearing: rotating it would orphan all existing
  ciphertext (no key-versioning/rotation scheme exists). Treat as a long-lived
  secret.

## Dependencies
`ENCRYPTION_KEY` env var; Supabase service-role client; consumed by
[03-gateway.md](03-gateway.md) / [05-reliability.md](05-reliability.md) and
`/v1/models`.
