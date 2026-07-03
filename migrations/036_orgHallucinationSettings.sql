-- =========================================
-- org_hallucination_settings (per-org Hallucination Detection config — singleton per org)
--
-- One row per org holding the whole Hallucination Detection configuration. Read
-- on every proxied request via the cached getActiveHallucinationConfig
-- (src/services/hallucination.service.ts); when no row exists or `enabled` is
-- false the gateway skips the feature entirely (zero overhead — one cached read
-- and nothing else). Toggling takes effect within the flag-cache TTL (~60s), and
-- immediately on write (the service invalidates its cache).
--
--   enabled     — master toggle. When false the LLM-as-a-Judge never runs.
--   sample_rate — percentage of successful responses to evaluate (bounds the
--                 evaluation cost). Constrained to the discrete set the dashboard
--                 offers: 1, 5, 10, 25, 50, 100.
--
-- The judge runs asynchronously AFTER the client response is flushed, using the
-- platform OpenAI key — never the org's provider keys. Results land on
-- request_logs (see migration 037). Extensible later (Cross-Model Verification,
-- Groundedness, Citation Verification) by adding columns or a jsonb config block.
-- =========================================
create table if not exists public.org_hallucination_settings (
  clerk_org_id text        primary key references public.organizations(clerk_org_id) on delete cascade,
  enabled      boolean     not null default false,   -- master toggle; judge never runs when false
  sample_rate  smallint    not null default 10 check (sample_rate in (1, 5, 10, 25, 50, 100)),
  created_by   text        references public.users(clerk_user_id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

drop trigger if exists org_hallucination_settings_set_updated_at on public.org_hallucination_settings;
create trigger org_hallucination_settings_set_updated_at
  before update on public.org_hallucination_settings
  for each row execute function public.set_updated_at();

alter table public.org_hallucination_settings enable row level security;
