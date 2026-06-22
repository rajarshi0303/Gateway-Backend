# 02 — Auth

## Purpose
Two ways to authenticate, both producing the **same** `req.gateway` shape so
downstream code is auth-agnostic. `orgId` from this layer is the multi-tenant
boundary for every DB query in the system.

## Key files
- [src/middleware/clerk-auth.ts](../src/middleware/clerk-auth.ts) — `requireOrg`
- [src/middleware/gateway-auth.ts](../src/middleware/gateway-auth.ts) — `requireGatewayAuth`
- [src/lib/gateway-keys.ts](../src/lib/gateway-keys.ts) — key prefix detection / hashing
- [src/services/gateway-keys.service.ts](../src/services/gateway-keys.service.ts) — `lookupGatewayKey`

## The `req.gateway` context
```ts
interface GatewayAuthContext {
  userId: string | null;          // null for api_key auth (no human user)
  orgId: string;                  // tenant boundary — always trusted, never from client
  orgRole: string | null;
  authType: "session" | "api_key";
}
```
Declared on the Express `Request` via global augmentation in `clerk-auth.ts`.

## Mechanism 1 — Clerk session (`requireOrg`)
Used on **dashboard routes**: `/me`, `/provider-keys`, `/api-keys`.
- Reads `getAuth(req)` from Clerk middleware.
- **401** if no `userId`; **400** if no active `orgId` ("select an organization").
- Populates `req.gateway` with `authType: "session"`.

## Mechanism 2 — Gateway API key (`requireGatewayAuth`)
Used on the whole **`/openai` surface**.
- Extracts a `Bearer` token; if it starts with `ag_live_` (`isGatewayKey`), it's
  treated as a gateway key:
  1. SHA-256 hash the raw key, look it up in `gateway_api_keys` (`lookupGatewayKey`).
  2. **401** if not found or revoked.
  3. Populate `req.gateway` with the key's `orgId`, `userId: null`,
     `authType: "api_key"`.
- **Fallback**: if there's no `ag_live_` bearer token, it falls through to the
  same Clerk-session logic as `requireOrg` (so the dashboard can also call
  `/openai` directly while logged in).

### Data flow (gateway key)
```
Authorization: Bearer ag_live_xxx
  → isGatewayKey() true
  → sha256(raw) → gateway_api_keys WHERE key_hash = … AND revoked_at IS NULL
  → { orgId, keyId }
  → req.gateway = { orgId, userId:null, authType:"api_key" }
  → (debounced) bump last_used_at  [see 09-api-keys.md]
```

## Mounting (important perf note)
[src/index.ts](../src/index.ts): `requireGatewayAuth` is mounted **once** on
`/openai`, before the three `/openai` routers. Mounting per-router would run the
gateway-key lookup 1–3× per request. One mount = exactly one key lookup;
`req.gateway` persists to whichever router matches.

## Business rules / edge cases
- **`orgId` is never client-supplied.** This is a hard repo invariant.
- A session without an active org is a **400**, not 401 — the user is
  authenticated but hasn't picked a tenant.
- `userId` is **null** for API-key auth; any per-user analytics/columns must
  tolerate null (e.g. `request_logs.clerk_user_id` FK is `on delete set null`).
- Revocation is immediate: `lookupGatewayKey` filters `revoked_at IS NULL`.
- Raw gateway keys are **never stored** — only their SHA-256 hash (see
  [09-api-keys.md](09-api-keys.md)).

## Logging

`requireGatewayAuth` logs **rejections only** (see [18-logging.md](18-logging.md)):

| Event | Step | Level | Fields |
|---|---|---|---|
| Invalid/revoked `ag_live_` key | `[auth]` | WARN | `reason: invalid_or_revoked` |
| No Clerk session | `[auth]` | WARN | `reason: unauthenticated` |
| Session without active org | `[auth]` | WARN | `reason: no_active_org` |

Successful auth is not logged in the middleware (one DB lookup per request would
add noise). Each `/openai` route records `authType` on its `[request] Request
received` line instead. `last_used_at` update failures log `[auth] ERROR` in
`gateway-keys.service.ts`.

## Dependencies
Clerk (`@clerk/express`) must be initialized (`clerkMiddleware()` in `index.ts`)
before either middleware runs. Gateway-key auth depends on the
`gateway_api_keys` table and the Supabase service-role client.
