-- =========================================
-- users table (mirrors Clerk identities)
-- =========================================
create table if not exists public.users (
  clerk_user_id  text        primary key,
  email          text        not null unique,
  first_name     text,
  last_name      text,
  image_url      text,
  username       text        unique,
  role           text        not null default 'user',
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- Helpful lookup index (email already unique, but keep an explicit one if you query by it often)
create index if not exists users_username_idx on public.users (username);

-- Auto-update updated_at on every UPDATE
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists users_set_updated_at on public.users;
create trigger users_set_updated_at
  before update on public.users
  for each row
  execute function public.set_updated_at();

-- Lock the table down. Server (service_role) bypasses RLS, so writes still work.
alter table public.users enable row level security;
