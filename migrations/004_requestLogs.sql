-- =========================================
-- request_logs (one row per gateway request)
-- =========================================
create table if not exists public.request_logs (
  id               uuid        primary key default gen_random_uuid(),
  clerk_org_id     text        not null references public.organizations(clerk_org_id) on delete cascade,
  clerk_user_id    text                 references public.users(clerk_user_id) on delete set null,
  provider         text        not null,
  model            text        not null,
  feature          text,
  input_tokens     int         not null default 0,
  output_tokens    int         not null default 0,
  total_tokens     int         not null default 0,
  cost_usd         numeric(12, 6),                     -- nullable in v1, filled in v1.5
  latency_ms       int         not null,
  status           text        not null check (status in ('ok','error')),
  error_message    text,
  created_at       timestamptz not null default now()
);

create index if not exists request_logs_org_time_idx on public.request_logs (clerk_org_id, created_at desc);
create index if not exists request_logs_org_model_idx on public.request_logs (clerk_org_id, model);

alter table public.request_logs enable row level security;
