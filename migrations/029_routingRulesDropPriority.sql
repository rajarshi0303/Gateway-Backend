-- =========================================
-- Drop routing_rules.priority
--
-- Priority was the explicit evaluation-order knob for routing rules (lower ran
-- first). It has been removed: rules are now evaluated newest-first by
-- created_at, and the first matching rule whose action model exists in the
-- catalog still wins (see src/routing/engine.ts).
--
-- The old composite index led with priority, so it's replaced by one ordered
-- for the new hot-path read: active rules for an org in created_at-desc order.
-- =========================================
drop index if exists public.routing_rules_org_priority_idx;

alter table public.routing_rules
  drop column if exists priority;

-- Hot-path read: rules for an org in evaluation order (newest first).
create index if not exists routing_rules_org_created_idx
  on public.routing_rules (clerk_org_id, created_at desc);
