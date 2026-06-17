# 11 — Organizations & Users

## Purpose
The multi-tenancy model. An **organization** (`clerk_org_id`) is the tenant
boundary for every resource: provider keys, gateway keys, request logs,
analytics. Users and orgs mirror Clerk identities into Postgres so the DB can
hold FKs and per-org settings. Per-org monthly budgets are a settings domain of
their own — see [16 — Cost Governance](16-cost-governance.md).

## Key files
- [src/services/org-settings.service.ts](../src/services/org-settings.service.ts) — cached `getOrgLogPayloads`
- [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts) / `/me` in [src/index.ts](../src/index.ts) — consumers
- Migrations 001 (`users`), 002 (`organizations` + `organization_members`), 011 (`log_payloads`)

## Tables (mirror of Clerk)
- **`users`** — `clerk_user_id` PK, email (unique), name/image/username, `role`.
- **`organizations`** — `clerk_org_id` PK, name, slug, `created_by` → users
  (`on delete restrict`), `log_payloads` flag.
- **`organization_members`** — `(clerk_org_id, clerk_user_id)` PK, `role`
  (`admin`/`member`).

All have `updated_at` auto-maintained by the shared `set_updated_at()` trigger,
and RLS enabled (the server uses the service-role key which bypasses RLS; RLS is
the lockdown for any non-service access).

> **Note:** there is no webhook/sync code for these tables in this backend repo —
> they're populated externally (Clerk webhooks elsewhere). This backend reads
> them and writes `created_by`/FK references; it assumes the rows exist.

## Org settings — `log_payloads`
The only per-org runtime setting consumed here. `getOrgLogPayloads(orgId)`:
- Reads `organizations.log_payloads`.
- **In-memory cached for 60s** (avoids a DB round-trip on the proxy hot path);
  a toggle takes effect within the TTL.
- **Fails closed**: any lookup error or unknown org → `false` (never store
  payloads when the flag can't be confirmed). Failures are **not** cached, so a
  transient blip doesn't pin logging off for a full TTL.

Drives whether [06-request-logs.md](06-request-logs.md) writes
`request_log_payloads` and whether the proxy accumulates the streamed response.

## The `/me` endpoint
`GET /me` (`requireOrg`) returns the resolved `req.gateway` context — used by the
dashboard to confirm the active org/user.

## Business rules / edge cases
- **`orgId` always from auth, never client input** — the foundational invariant.
- Every tenant-scoped query filters on `clerk_org_id`.
- `organizations.created_by` is `on delete restrict` (can't delete a user who
  founded an org); `request_logs.clerk_user_id` is `on delete set null`;
  most child tables cascade on org delete.
- Payload logging defaults **off** (privacy/cost sensitive) — opt-in per org.

## Dependencies
Clerk (identity source of truth); Supabase. The `log_payloads` cache is
process-local (not shared across instances) — each instance converges within its
own 60s TTL.
