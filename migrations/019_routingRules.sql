-- =========================================
-- routing_rules (org-wide "IF condition THEN use model" overrides for `model: "auto"`)
--
-- Evaluated by the routing engine (src/routing/engine.ts) BEFORE any routing
-- goal — explicit business rules win over generic optimization goals. Rules are
-- evaluated in `priority` order (lower first); the first matching rule whose
-- action model exists in the model catalog wins.
--
--   condition (jsonb): { field, operator, value }
--     field    — "task" (client-supplied label) | "prompt_tokens" (estimated)
--     operator — "eq" | "gt" | "gte" | "lt" | "lte"  (task uses "eq" only)
--     value    — string (task) | number (prompt_tokens)
--   action (jsonb): { model, provider? }
--     model    — catalog model name to route to
--     provider — optional; derived from the catalog when omitted
-- =========================================
create table if not exists public.routing_rules (
  id              uuid        primary key default gen_random_uuid(),
  clerk_org_id    text        not null references public.organizations(clerk_org_id) on delete cascade,
  created_by      text        references public.users(clerk_user_id) on delete set null,
  enabled         boolean     not null default true,
  priority        int         not null default 100,   -- lower runs first
  condition       jsonb       not null,
  action          jsonb       not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- Hot-path read: active rules for an org in evaluation order.
create index if not exists routing_rules_org_priority_idx
  on public.routing_rules (clerk_org_id, priority, created_at);

alter table public.routing_rules enable row level security;
