-- =========================================
-- Cost Governance V1 — organization-level monthly budgets.
--
-- Three tables + one atomic RPC:
--   org_budgets    — per-org budget configuration (singleton per org).
--   budget_periods — current + historical spend per billing period (calendar
--                    month, UTC). Source of fast lookups on the request path;
--                    request_logs remains the reconciliation source of truth.
--   budget_actions — audit trail of budget actions (alerts, fallbacks, blocks);
--                    powers the dashboard "Recent Alerts" widget.
--
--   increment_org_spend(...) — atomically add a request's cost to the current
--   period and mark any newly-crossed alert thresholds exactly once.
-- =========================================

-- -----------------------------------------
-- org_budgets (config — read on every proxied request via the cached
-- getActiveBudget; when no row exists or `enabled` is false the gateway skips
-- budget enforcement entirely, mirroring org_guardrails).
--
--   enforcement_policy:
--     notify_only   — never block; alerts only.
--     hard_stop     — block with 403 budget_exceeded once over budget.
--     fallback_model — reroute over-budget requests to a configured cheaper
--                      provider/model (fallback_provider/fallback_model).
--   alert_thresholds — usage percentages that trigger an alert (default 80/90/100).
-- -----------------------------------------
create table if not exists public.org_budgets (
  clerk_org_id        text        primary key references public.organizations(clerk_org_id) on delete cascade,
  enabled             boolean     not null default false,   -- master toggle; enforcement bypassed when false
  monthly_limit_usd   numeric(12, 2),                       -- null until configured
  enforcement_policy  text        not null default 'notify_only'
                        check (enforcement_policy in ('notify_only', 'hard_stop', 'fallback_model')),
  alert_thresholds    int[]       not null default '{80,90,100}',
  fallback_provider   text,                                 -- used only for fallback_model policy
  fallback_model      text,
  created_by          text        references public.users(clerk_user_id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

drop trigger if exists org_budgets_set_updated_at on public.org_budgets;
create trigger org_budgets_set_updated_at
  before update on public.org_budgets
  for each row execute function public.set_updated_at();

alter table public.org_budgets enable row level security;

-- -----------------------------------------
-- budget_periods (one row per org per billing period). period_start is the first
-- day of the calendar month (UTC). A new month lazily creates a fresh row with
-- spend 0 and empty alerts_sent — historical rows are never modified, so prior
-- usage and alerts remain available for reporting / audit / reconciliation.
--
--   alerts_sent — jsonb array of threshold percentages already alerted this
--                 period, e.g. [80, 90, 100]. Used to fire each alert once.
--   over_budget — true once spend_usd >= the limit in force at update time.
-- -----------------------------------------
create table if not exists public.budget_periods (
  clerk_org_id  text          not null references public.organizations(clerk_org_id) on delete cascade,
  period_start  date          not null,                     -- first day of month (UTC)
  spend_usd     numeric(14, 6) not null default 0,
  alerts_sent   jsonb         not null default '[]'::jsonb,
  over_budget   boolean       not null default false,
  created_at    timestamptz   not null default now(),
  updated_at    timestamptz   not null default now(),
  primary key (clerk_org_id, period_start)
);

-- Most-recent-period-first lookups for reporting.
create index if not exists budget_periods_org_period_idx
  on public.budget_periods (clerk_org_id, period_start desc);

drop trigger if exists budget_periods_set_updated_at on public.budget_periods;
create trigger budget_periods_set_updated_at
  before update on public.budget_periods
  for each row execute function public.set_updated_at();

alter table public.budget_periods enable row level security;

-- -----------------------------------------
-- budget_actions (audit trail). One row per budget action taken. Written
-- best-effort, mirroring guardrail_violations.
--
--   action    — alert_sent | fallback_applied | request_blocked
--   threshold — the crossed usage percentage (alert_sent only)
--   detail    — human-readable context (e.g. "spend $42.00 of $50.00", fallback target)
-- -----------------------------------------
create table if not exists public.budget_actions (
  id            uuid        primary key default gen_random_uuid(),
  clerk_org_id  text        not null references public.organizations(clerk_org_id) on delete cascade,
  period_start  date        not null,
  action        text        not null check (action in ('alert_sent', 'fallback_applied', 'request_blocked')),
  threshold     int,
  detail        text,
  created_at    timestamptz not null default now()
);

-- Hot path for the dashboard "Recent Alerts" list: recent actions per org.
create index if not exists budget_actions_org_created_idx
  on public.budget_actions (clerk_org_id, created_at desc);

alter table public.budget_actions enable row level security;

-- -----------------------------------------
-- increment_org_spend — atomically record a request's cost against the current
-- billing period and report any newly-crossed alert thresholds.
--
-- The upsert takes a row-level lock on the (org, period) row that is held until
-- the function's transaction commits, so concurrent requests for the same org
-- serialize: spend increments never lose updates, and each alert threshold is
-- marked (and therefore alerted) exactly once per period even under concurrency.
--
-- Returns the post-increment spend, the thresholds crossed by THIS call (so the
-- caller can alert once), and whether the org is now over budget.
-- -----------------------------------------
create or replace function public.increment_org_spend(
  p_org_id       text,
  p_period_start date,
  p_amount       numeric,
  p_limit        numeric,
  p_thresholds   int[]
)
returns table (new_spend numeric, newly_crossed int[], over_budget boolean)
language plpgsql
as $$
declare
  v_new      numeric;
  v_sent     jsonb;
  v_crossed  int[] := '{}';
  v_over     boolean := false;
  t          int;
begin
  insert into public.budget_periods (clerk_org_id, period_start, spend_usd)
    values (p_org_id, p_period_start, p_amount)
  on conflict (clerk_org_id, period_start)
    do update set spend_usd = public.budget_periods.spend_usd + p_amount
  returning spend_usd, alerts_sent into v_new, v_sent;

  if p_limit is not null and p_limit > 0 then
    v_over := v_new >= p_limit;
    if p_thresholds is not null then
      foreach t in array p_thresholds loop
        -- newly crossed: at/above the threshold AND not previously alerted.
        if (v_new / p_limit) * 100 >= t and not (v_sent @> to_jsonb(t)) then
          v_crossed := array_append(v_crossed, t);
          v_sent := v_sent || to_jsonb(t);
        end if;
      end loop;
    end if;

    update public.budget_periods
      set alerts_sent = v_sent,
          over_budget = v_over
      where clerk_org_id = p_org_id and period_start = p_period_start;
  end if;

  return query select v_new, v_crossed, v_over;
end;
$$;
