-- =========================================
-- organizations table (mirrors Clerk organizations)
-- =========================================
create table if not exists public.organizations (
  clerk_org_id  text        primary key,
  name          text        not null,
  slug          text        unique,
  image_url     text,
  created_by    text        not null references public.users(clerk_user_id) on delete restrict,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists organizations_slug_idx on public.organizations (slug);

drop trigger if exists organizations_set_updated_at on public.organizations;
create trigger organizations_set_updated_at
  before update on public.organizations
  for each row execute function public.set_updated_at();

alter table public.organizations enable row level security;

-- =========================================
-- organization_members (mirrors Clerk org memberships + role)
-- =========================================
create table if not exists public.organization_members (
  clerk_org_id   text not null references public.organizations(clerk_org_id) on delete cascade,
  clerk_user_id  text not null references public.users(clerk_user_id) on delete cascade,
  role           text not null check (role in ('admin','member')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (clerk_org_id, clerk_user_id)
);

create index if not exists org_members_user_idx on public.organization_members (clerk_user_id);

drop trigger if exists org_members_set_updated_at on public.organization_members;
create trigger org_members_set_updated_at
  before update on public.organization_members
  for each row execute function public.set_updated_at();

alter table public.organization_members enable row level security;
