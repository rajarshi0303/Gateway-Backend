-- =========================================
-- org_hallucination_settings: widen sample_rate from the fixed preset set to any
-- whole percentage in [1, 100].
--
-- Migration 036 constrained sample_rate to the discrete dashboard presets
-- (1, 5, 10, 25, 50, 100). The dashboard now accepts a free 1–100 integer input
-- (with those values still offered as quick-picks), so the CHECK is relaxed to a
-- range. smallint already covers 1–100, so the column type is unchanged.
--
-- The inline CHECK from 036 is auto-named `org_hallucination_settings_sample_rate_check`;
-- drop it and re-add the range constraint under the same name.
-- =========================================
alter table public.org_hallucination_settings
  drop constraint if exists org_hallucination_settings_sample_rate_check;

alter table public.org_hallucination_settings
  add constraint org_hallucination_settings_sample_rate_check
  check (sample_rate between 1 and 100);
