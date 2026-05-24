-- =========================================
-- gateway_api_keys (per-org API keys clients use to call /chat)
-- =========================================
create table if not exists public.gateway_api_keys (
  id              uuid        primary key default gen_random_uuid(),
  clerk_org_id    text        not null references public.organizations(clerk_org_id) on delete cascade,
  name            text        not null check (length(trim(name)) > 0),
  key_hash        text        not null unique,        -- sha256(raw_key) hex; lookup happens on this
  key_prefix      text        not null,               -- first 12 chars of raw key, e.g. "ag_live_abc1"
  last4           text        not null,               -- last 4 chars, for UI display
  created_by      text                 references public.users(clerk_user_id) on delete set null,
  created_at      timestamptz not null default now(),
  last_used_at    timestamptz,
  revoked_at      timestamptz
);

create index if not exists gateway_api_keys_org_time_idx
  on public.gateway_api_keys (clerk_org_id, created_at desc);

alter table public.gateway_api_keys enable row level security;
