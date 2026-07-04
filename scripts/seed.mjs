// scripts/seed.mjs — run the SQL seed against the Supabase database.
//
//   npm run seed              # seed (re-runnable; resets this org's rows), verify, and print a summary
//
// One command: it always applies seed.sql, then prints a per-table row-count +
// analytics-window summary so you know the seed landed and every dashboard window
// is populated.
//
// This is the single source of truth for database seed data (the frontend used
// to own it; it now lives here alongside migrations/).
//
// Connects with SUPABASE_DB_URL (service-role / direct Postgres connection — the
// Supabase transaction pooler, port 6543). Never goes through PostgREST /
// supabase-js, so it can run the DELETE/INSERT seed as one transaction.
//
// `pg` is a dependency of this repo. Env vars are loaded from .env (then
// .env.local if present) by a tiny inline parser, so this works regardless of
// Node version (no reliance on --env-file).

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

// ── Minimal .env loader (.env wins; .env.local fills gaps; never overrides real env) ──
function loadEnv(file) {
  const path = join(root, file);
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue; // existing env / earlier file wins
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}
loadEnv(".env");
loadEnv(".env.local");

const ORG_ID = "org_3E8gh2R55tXz1luHBdAKWJG6pIL";

async function main() {
  const connectionString = process.env.SUPABASE_DB_URL;
  if (!connectionString) {
    console.error(
      "\n✗ Missing SUPABASE_DB_URL. Add it to .env (Supabase → Connect →\n" +
        "  Transaction pooler, port 6543) before running the seed.\n",
    );
    process.exit(1);
  }

  const sql = readFileSync(join(root, "seed", "seed.sql"), "utf8");

  const pool = new Pool({
    connectionString,
    // Supabase requires TLS; the pooler cert isn't in the default trust chain.
    // The connection is still encrypted.
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15_000,
  });

  console.log("→ Seeding database (org " + ORG_ID + ") …");
  const started = Date.now();

  try {
    // seed.sql is a single BEGIN/COMMIT transaction; one query() runs it whole.
    await pool.query(sql);
    console.log(`✓ Seed applied in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    await verify(pool);
  } catch (err) {
    console.error("\n✗ Seed failed:\n", err.message || err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

async function verify(pool) {
  const { rows } = await pool.query(
    `select 'request_logs'        t, count(*)::int n from public.request_logs        where clerk_org_id = $1
     union all select 'request_log_payloads', count(*)::int from public.request_log_payloads p join public.request_logs r on r.id = p.request_log_id where r.clerk_org_id = $1
     union all select 'guardrail_violations', count(*)::int from public.guardrail_violations where clerk_org_id = $1
     union all select 'budget_periods',       count(*)::int from public.budget_periods       where clerk_org_id = $1
     union all select 'budget_actions',       count(*)::int from public.budget_actions       where clerk_org_id = $1
     union all select 'cost_forecasts',       count(*)::int from public.cost_forecasts       where clerk_org_id = $1
     union all select 'cost_anomalies',       count(*)::int from public.cost_anomalies       where clerk_org_id = $1
     union all select 'feature_routing_policies', count(*)::int from public.feature_routing_policies where clerk_org_id = $1
     union all select 'prompt_templates',     count(*)::int from public.prompt_templates     where clerk_org_id = $1
     union all select 'gateway_api_keys',     count(*)::int from public.gateway_api_keys     where clerk_org_id = $1
     union all select 'provider_keys',        count(*)::int from public.provider_keys        where clerk_org_id = $1
     union all select 'organization_members', count(*)::int from public.organization_members where clerk_org_id = $1
     union all select 'org_guardrails',       count(*)::int from public.org_guardrails       where clerk_org_id = $1
     union all select 'org_hallucination_settings', count(*)::int from public.org_hallucination_settings where clerk_org_id = $1
     union all select 'org_budgets',          count(*)::int from public.org_budgets          where clerk_org_id = $1
     union all select 'org_quality_scores',   count(*)::int from public.org_quality_scores   where clerk_org_id = $1
     union all select 'model_pricing',        count(*)::int from public.model_pricing
     union all select 'routing_metrics',      count(*)::int from public.routing_metrics
     order by t`,
    [ORG_ID],
  );
  console.log("\n  Row counts:");
  for (const r of rows) console.log(`    ${r.t.padEnd(22)} ${r.n}`);

  const windows = await pool.query(
    `select '24h' w, count(*)::int n from public.request_logs where clerk_org_id = $1 and started_at >= now() - interval '24 hours'
     union all select '7d',  count(*)::int from public.request_logs where clerk_org_id = $1 and started_at >= now() - interval '7 days'
     union all select '30d', count(*)::int from public.request_logs where clerk_org_id = $1 and started_at >= now() - interval '30 days'
     union all select '90d', count(*)::int from public.request_logs where clerk_org_id = $1 and started_at >= now() - interval '90 days'`,
    [ORG_ID],
  );
  console.log("\n  Analytics windows (request_logs):");
  for (const r of windows.rows) console.log(`    ${r.w.padEnd(6)} ${r.n}`);
  console.log("");
}

main();
