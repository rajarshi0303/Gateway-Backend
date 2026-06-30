-- =========================================
-- Add a partial index for the getActivePolicies hot-path read.
--
-- The query in src/services/feature-policies.service.ts filters by
-- (clerk_org_id, enabled = true). Without this index, Postgres satisfies the
-- clerk_org_id predicate via the dashboard-list index and then filters `enabled`
-- in memory. As orgs accumulate disabled policies the in-memory scan grows.
--
-- This partial index covers only enabled rows, letting Postgres satisfy both
-- predicates at the index level and skip disabled rows entirely.
-- =========================================
create index if not exists feature_routing_policies_active_idx
  on public.feature_routing_policies (clerk_org_id)
  where enabled = true;
