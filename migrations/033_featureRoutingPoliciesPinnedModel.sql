-- =========================================
-- feature_routing_policies.pinned_model — force a specific model for a policy
--
-- When set, the routing engine (src/routing/engine.ts) routes directly to this
-- model immediately after resolving the policy, skipping required-capabilities,
-- input-token, preferred-providers/models, and goal ranking — provided the
-- model is a known catalog entry AND the org has a connected key for its
-- provider. Otherwise the engine falls through to the normal pipeline
-- (fail-open, same degradation as the input_token rule).
-- =========================================
alter table public.feature_routing_policies
  add column if not exists pinned_model text;
