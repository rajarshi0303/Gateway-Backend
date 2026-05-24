-- =========================================
-- provider_keys (BYOK: per-org encrypted LLM provider keys)
-- =========================================
create table if not exists public.provider_keys (
  id              uuid        primary key default gen_random_uuid(),
  clerk_org_id    text        not null references public.organizations(clerk_org_id) on delete cascade,
  provider        text        not null check (provider in ('openai')),
  encrypted_key   text        not null,
  key_iv          text        not null,
  key_auth_tag    text        not null,
  key_preview     text        not null,   -- e.g. "sk-...A8c2" for UI display
  created_by      text        not null references public.users(clerk_user_id) on delete restrict,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (clerk_org_id, provider)
);

create index if not exists provider_keys_org_idx on public.provider_keys (clerk_org_id);

drop trigger if exists provider_keys_set_updated_at on public.provider_keys;
create trigger provider_keys_set_updated_at
  before update on public.provider_keys
  for each row execute function public.set_updated_at();

alter table public.provider_keys enable row level security;
