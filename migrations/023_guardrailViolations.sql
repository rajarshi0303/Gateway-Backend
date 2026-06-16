-- =========================================
-- guardrail_violations (audit trail of every guardrail action taken)
--
-- Written fire-and-forget (src/logging/guardrail-violation-log.ts) whenever a
-- guardrail detects/warns/masks/blocks. One row per (request, guardrail) hit.
--
-- PRIVACY: `reason` must never contain the matched PII value or the blocked
-- content itself — store counts / types / a keyword label only. Mirrors the
-- repo invariant of never logging sensitive data.
--
--   guardrail_type — pii | prompt_injection | keyword_blocking
--                    | max_input_tokens | max_cost_per_request
--   phase          — safety | usage | output
--   action         — detect | warn | mask | cap | block
-- =========================================
create table if not exists public.guardrail_violations (
  id              uuid        primary key default gen_random_uuid(),
  clerk_org_id    text        not null references public.organizations(clerk_org_id) on delete cascade,
  request_id      text        not null,     -- gateway-generated per request (crypto.randomUUID)
  guardrail_type  text        not null,
  phase           text        not null,
  action          text        not null,
  reason          text        not null,     -- redacted, safe to log (no raw PII / content)
  model           text,
  provider        text,
  created_at      timestamptz not null default now()
);

-- Hot path for the dashboard violations list: recent violations per org.
create index if not exists guardrail_violations_org_created_idx
  on public.guardrail_violations (clerk_org_id, created_at desc);

alter table public.guardrail_violations enable row level security;
