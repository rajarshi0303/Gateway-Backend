-- =========================================
-- org_guardrails (per-org safety / privacy / usage controls — singleton per org)
--
-- One row per org holding the whole guardrail configuration. Read on every
-- proxied request via the cached getActiveGuardrails (src/services/guardrails.service.ts);
-- when no row exists or `enabled` is false the gateway bypasses the guardrail
-- engine entirely (zero overhead). Toggling takes effect within the flag-cache
-- TTL (~60s), and immediately on write (the service invalidates its cache).
--
--   config (jsonb): each block is independently toggled; an absent key (or an
--   action of "disabled") means that guardrail is off. Shape:
--     pii:                { action: "detect"|"mask"|"block", types: string[] }
--     prompt_injection:   { action: "warn"|"block" }
--     keyword_blocking:   { action: "warn"|"block", keywords: string[] }
--     max_input_tokens:   { limit: number }            -- safety phase, pre-routing
--     max_cost_per_request: { limit_usd: number }      -- usage phase, post-routing
-- =========================================
create table if not exists public.org_guardrails (
  clerk_org_id    text        primary key references public.organizations(clerk_org_id) on delete cascade,
  enabled         boolean     not null default false,   -- master toggle; engine bypassed when false
  config          jsonb       not null default '{}'::jsonb,
  created_by      text        references public.users(clerk_user_id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

drop trigger if exists org_guardrails_set_updated_at on public.org_guardrails;
create trigger org_guardrails_set_updated_at
  before update on public.org_guardrails
  for each row execute function public.set_updated_at();

alter table public.org_guardrails enable row level security;
