-- Model pricing table: populated by the daily LiteLLM registry sync.
-- All cost columns are per-token (not per-1K) matching the LiteLLM convention.
-- The server's in-memory Map is loaded from this table at startup and refreshed
-- after every successful sync run.
CREATE TABLE model_pricing (
  model_name                       TEXT PRIMARY KEY,
  provider                         TEXT NOT NULL,           -- 'openai' | 'anthropic'
  mode                             TEXT NOT NULL DEFAULT 'chat',
  input_cost_per_token             NUMERIC(20, 10),
  output_cost_per_token            NUMERIC(20, 10),
  cache_creation_input_token_cost  NUMERIC(20, 10),         -- Anthropic cache-write (5m TTL)
  cache_read_input_token_cost      NUMERIC(20, 10),         -- prompt-cache read rate
  output_cost_per_reasoning_token  NUMERIC(20, 10),         -- o-series / extended thinking
  max_input_tokens                 INTEGER,
  max_output_tokens                INTEGER,
  supports_prompt_caching          BOOLEAN NOT NULL DEFAULT FALSE,
  supports_reasoning               BOOLEAN NOT NULL DEFAULT FALSE,
  last_synced_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at                       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER set_model_pricing_updated_at
  BEFORE UPDATE ON model_pricing
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX model_pricing_provider_idx ON model_pricing (provider);

-- Audit log for every pricing sync run. Each row captures counts and the full
-- set of cost changes detected during that run.
-- changes:      ALL models whose cost changed (any size)
-- high_changes: subset of changes that exceeded the configured alert threshold
CREATE TABLE pricing_sync_logs (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at     TIMESTAMPTZ,
  models_fetched   INTEGER,
  models_upserted  INTEGER,
  models_changed   INTEGER,
  changes          JSONB,      -- [{ model, field, old_value, new_value, change_pct }]
  high_changes     JSONB,      -- subset where change_pct > threshold
  status           TEXT        NOT NULL DEFAULT 'running',  -- 'running' | 'completed' | 'failed'
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
