-- =========================================
-- Drop the retired max_cost_per_request guardrail config
--
-- The "Max Cost Per Request" guardrail and its nested "Cost-Aware Routing"
-- option (cost_aware_routing / candidates) have been removed from the product.
-- The guardrail config schema (Backend/src/guardrails/types.ts) is `.strict()`,
-- so any stored org_guardrails.config that still carries a `max_cost_per_request`
-- key would now FAIL validation on the hot path (getActiveGuardrails) and on the
-- dashboard read — silently disabling ALL of that org's guardrails until a manual
-- re-save. Strip the key from existing rows so the remaining guardrails keep
-- working unchanged.
--
-- Historical guardrail_violations rows (guardrail_type = 'max_cost_per_request')
-- are intentionally PRESERVED for audit; the application simply stops creating new
-- ones. `guardrail_type` is a free-text column (not a PG enum), so no type change
-- is needed.
--
-- Idempotent: re-running is a no-op once the key is gone.
-- =========================================
update public.org_guardrails
set config = config - 'max_cost_per_request'
where config ? 'max_cost_per_request';
