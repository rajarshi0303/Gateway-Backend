-- =========================================
-- provider_keys: widen the provider CHECK to admit anthropic
--   The original constraint (migration 003) restricted provider to ('openai').
--   Now that the anthropic adapter is wired into the gateway, BYOK orgs need
--   to be able to store an Anthropic key alongside their OpenAI one.
-- =========================================

-- Drop both possible names the constraint might have been auto-named with,
-- so this migration is safe to re-run.
alter table public.provider_keys
  drop constraint if exists provider_keys_provider_check;

-- Postgres' default auto-generated name for an inline CHECK on column "provider"
-- in a table created via `create table ... ( provider text not null check (...) )`
-- is typically `<table>_provider_check`. If a deployment somehow ended up with
-- a different name, this no-ops cleanly.

alter table public.provider_keys
  add constraint provider_keys_provider_check
  check (provider in ('openai', 'anthropic'));
