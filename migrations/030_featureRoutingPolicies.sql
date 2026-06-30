-- =========================================
-- feature_routing_policies — Intelligent Routing V2 (replaces routing_rules)
--
-- One routing policy per feature per org (plus an optional org default policy),
-- resolved for `model: "auto"` requests. The SDK only declares WHAT the request
-- is via metadata.feature; this table declares HOW that feature is routed. The
-- dashboard is the single source of truth — there is no per-request goal/task.
--
--   feature      — the feature this policy routes (e.g. "chat"). NULL marks the
--                  org's single Default Routing Policy (is_default = true).
--   goal         — "cheapest" | "fastest" | "best_quality" | "balanced"
--   required_capabilities (jsonb array) — hard filter; a candidate must support
--                  every listed capability ("reasoning"|"coding"|"vision"|"tools").
--   preferred_providers (jsonb array)   — soft preference; narrows candidates to
--                  these providers when at least one is viable, else ignored.
--   preferred_models (jsonb array)      — soft preference over catalog model names.
--   input_token (jsonb, nullable)       — migrated Input-Token routing. When the
--                  estimated prompt size matches, pin a specific model:
--                  { operator: "eq"|"gt"|"gte"|"lt"|"lte", value: int,
--                    action: { model, provider? } }
--
-- Resolution (src/routing/engine.ts): feature policy → else org default policy →
-- else a hardcoded balanced default. There is no rule ordering or priority.
-- =========================================
create table if not exists public.feature_routing_policies (
  id                     uuid        primary key default gen_random_uuid(),
  clerk_org_id           text        not null references public.organizations(clerk_org_id) on delete cascade,
  created_by             text        references public.users(clerk_user_id) on delete set null,
  feature                text,                                   -- NULL = default policy
  is_default             boolean     not null default false,
  goal                   text        not null,
  required_capabilities  jsonb       not null default '[]'::jsonb,
  preferred_providers    jsonb       not null default '[]'::jsonb,
  preferred_models       jsonb       not null default '[]'::jsonb,
  input_token            jsonb,                                  -- nullable; pinned-model token rule
  enabled                boolean     not null default true,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

-- Exactly one policy per (org, feature). Named features only — the default row
-- has feature = NULL and is governed by the partial unique index below.
create unique index if not exists feature_routing_policies_org_feature_idx
  on public.feature_routing_policies (clerk_org_id, feature)
  where feature is not null;

-- At most one Default Routing Policy per org.
create unique index if not exists feature_routing_policies_org_default_idx
  on public.feature_routing_policies (clerk_org_id)
  where is_default;

-- Dashboard list read.
create index if not exists feature_routing_policies_org_idx
  on public.feature_routing_policies (clerk_org_id, created_at desc);

alter table public.feature_routing_policies enable row level security;

-- =========================================
-- Drop the V1 routing_rules table — V2 is a clean cutover with no row migration.
-- =========================================
drop index if exists public.routing_rules_org_created_idx;
drop table if exists public.routing_rules;
