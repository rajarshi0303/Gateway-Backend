-- =========================================
-- prompt_templates (per-user, per-org reusable Playground settings snapshots)
-- =========================================
create table if not exists public.prompt_templates (
  id              uuid        primary key default gen_random_uuid(),
  clerk_org_id    text        not null references public.organizations(clerk_org_id) on delete cascade,
  clerk_user_id   text        not null references public.users(clerk_user_id) on delete cascade,
  name            text        not null check (length(trim(name)) > 0),
  settings        jsonb       not null,                 -- full Playground settings snapshot
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists prompt_templates_user_time_idx
  on public.prompt_templates (clerk_org_id, clerk_user_id, updated_at desc);

-- one template name per user within an org (case-insensitive)
create unique index if not exists prompt_templates_user_name_idx
  on public.prompt_templates (clerk_org_id, clerk_user_id, lower(name));

alter table public.prompt_templates enable row level security;
