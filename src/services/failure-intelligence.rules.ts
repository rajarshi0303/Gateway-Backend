// =========================================================================
// AI Failure Intelligence — deterministic rule engine.
//
// Pure, I/O-free. Given the aggregates returned by the failure_scan() SQL function
// (current window + preceding equal-length window, per failure signal) it produces
// a ranked list of actionable failure CLUSTERS. Every cluster's title, root cause,
// suggested fix, and base severity comes from ONE central catalog (CLUSTER_CATALOG);
// the build loop is fully data-driven, so adding a cluster is: add a catalog entry
// + map its signal — no engine-logic changes. There is NO LLM and NO network.
// Identical input always yields identical output, so this is fully unit-testable.
//
// Failures arrive on three surfaces (see failure_scan()): normalized error_type
// signals from request_logs, guardrail block/cap actions, and high-risk
// hallucinations. The engine maps each raw signal to a catalog cluster (several
// signals may merge into one), then applies uniform severity/trend/ranking rules.
// =========================================================================

export type FailureSeverity = "info" | "warning" | "critical";
export type FailureTrend = "up" | "down" | "flat";

export interface FailureCluster {
  id: string; // stable, e.g. "cluster:rate_limit"
  title: string;
  severity: FailureSeverity;
  count: number; // failures in the current window
  delta_pct: number | null; // period-over-period % change, null when no baseline
  trend: FailureTrend;
  root_cause: string;
  suggested_fix: string;
  top_provider: string | null;
  top_model: string | null;
  models_affected: number;
  share_pct: number; // % of all failures this window
}

/** One signal key's current-vs-previous counts (from failure_scan). */
export interface SignalRow {
  key: string;
  count_cur: number;
  count_prev: number;
  top_provider: string | null;
  top_model: string | null;
  models_affected: number;
}

/** High-risk hallucination aggregate (a single bucket, no per-key breakdown). */
export interface HallucinationRow {
  count_cur: number;
  count_prev: number;
  top_provider: string | null;
  top_model: string | null;
  models_affected: number;
}

export interface FailureScan {
  window: { from: string; to: string; prev_from: string; span_secs: number };
  totals: { failures_cur: number; failures_prev: number };
  by_signal: SignalRow[];
  by_guardrail: SignalRow[];
  hallucination: HallucinationRow;
}

export type RangeKey = "24h" | "7d" | "30d" | "90d";

// ── The ONE place cluster metadata lives ──────────────────────────────────────
// Add a new cluster here, then map its raw signal(s) below. buildFailureClusters
// needs no edits: it renders every cluster generically from this catalog.
export interface ClusterDef {
  id: string; // catalog id (the map targets)
  title: string;
  baseSeverity: FailureSeverity;
  inherentlyCritical?: boolean; // auth/quota/config — never de-escalated
  rootCause: string;
  suggestedFix: string;
}

const CLUSTER_CATALOG: Record<string, ClusterDef> = {
  rate_limit: {
    id: "rate_limit",
    title: "Rate Limit Errors",
    baseSeverity: "warning",
    rootCause: "Provider request/token-per-minute limit was hit.",
    suggestedFix: "Raise your TPM/RPM tier or enable fallback routing.",
  },
  quota: {
    id: "quota",
    title: "Quota / Billing Exhausted",
    baseSeverity: "critical",
    inherentlyCritical: true,
    rootCause: "The provider account's quota or billing balance is exhausted.",
    suggestedFix: "Add credits or raise the account quota with the provider.",
  },
  auth: {
    id: "auth",
    title: "Authentication Errors",
    baseSeverity: "critical",
    inherentlyCritical: true,
    rootCause: "The provider key was rejected (invalid, expired, or lacks access).",
    suggestedFix: "Rotate or re-verify the provider key in Provider Keys.",
  },
  timeout: {
    id: "timeout",
    title: "Timeouts",
    baseSeverity: "warning",
    rootCause: "The upstream response exceeded the gateway timeout.",
    suggestedFix: "Lower max_tokens, retry, or route to a faster model.",
  },
  token_limit: {
    id: "token_limit",
    title: "Token Limit Errors",
    baseSeverity: "warning",
    rootCause: "The prompt exceeded the model's context window.",
    suggestedFix: "Truncate the prompt or use a larger-context model.",
  },
  upstream: {
    id: "upstream",
    title: "Upstream Provider Errors",
    baseSeverity: "warning",
    rootCause: "The provider returned a 5xx server error.",
    suggestedFix: "Enable a fallback provider; transient 5xx are already retried.",
  },
  network: {
    id: "network",
    title: "Network Errors",
    baseSeverity: "warning",
    rootCause: "A socket, DNS, or TLS failure prevented reaching the provider.",
    suggestedFix: "Usually transient and retried; check network/provider status.",
  },
  invalid: {
    id: "invalid",
    title: "Invalid Requests (4xx)",
    baseSeverity: "info",
    rootCause: "The request was malformed or referenced an unknown model.",
    suggestedFix: "Fix the request shape or the model id.",
  },
  configuration: {
    id: "configuration",
    title: "Configuration Errors",
    baseSeverity: "critical",
    inherentlyCritical: true,
    rootCause: "No provider key is configured for the requested provider.",
    suggestedFix: "Add the provider key in Provider Keys.",
  },
  circuit: {
    id: "circuit",
    title: "Provider Circuit Open",
    baseSeverity: "warning",
    rootCause: "The provider was skipped because its circuit breaker is open.",
    suggestedFix: "Restore provider health; the breaker auto-resets in ~5 min.",
  },
  disconnect: {
    id: "disconnect",
    title: "Client Disconnects",
    baseSeverity: "info",
    rootCause: "The caller aborted before the response completed.",
    suggestedFix: "Usually benign; check client-side timeouts if frequent.",
  },
  prompt_injection: {
    id: "prompt_injection",
    title: "Prompt Injection",
    baseSeverity: "warning",
    rootCause: "The safety guardrail blocked suspected prompt-injection patterns.",
    suggestedFix: "Review the offending prompts or tune the guardrail.",
  },
  content_moderation: {
    id: "content_moderation",
    title: "Content Moderation Blocks",
    baseSeverity: "warning",
    rootCause: "Content moderation flagged and blocked the request.",
    suggestedFix: "Adjust the content or the moderation threshold.",
  },
  pii: {
    id: "pii",
    title: "PII Blocks",
    baseSeverity: "info",
    rootCause: "The guardrail blocked a request containing detected PII.",
    suggestedFix: "Consider masking PII instead of blocking.",
  },
  keyword_blocking: {
    id: "keyword_blocking",
    title: "Keyword Blocks",
    baseSeverity: "info",
    rootCause: "A blocked keyword matched the request.",
    suggestedFix: "Review the keyword blocklist.",
  },
  max_input_tokens: {
    id: "max_input_tokens",
    title: "Input Token Cap",
    baseSeverity: "info",
    rootCause: "The input exceeded the configured max-input-tokens cap.",
    suggestedFix: "Raise the cap or truncate the input.",
  },
  hallucination: {
    id: "hallucination",
    title: "Hallucinations",
    baseSeverity: "warning",
    rootCause: "Responses were judged low-confidence / poorly grounded.",
    suggestedFix: "Add grounding/RAG context and lower temperature.",
  },
  other: {
    id: "other",
    title: "Other Failures",
    baseSeverity: "info",
    rootCause: "Failures that don't match a known category.",
    suggestedFix: "Inspect recent failed requests for the specific error.",
  },
};

// Maps every raw error_type signal (from failure_scan by_signal) → a catalog id.
// Multiple signals may point to one id (the 4xx merge); anything unmapped folds
// into "other" so nothing is silently dropped.
const SIGNAL_TO_CLUSTER: Record<string, string> = {
  rate_limit: "rate_limit",
  quota_exceeded: "quota",
  auth: "auth",
  timeout: "timeout",
  token_limit: "token_limit",
  upstream_error: "upstream",
  network_error: "network",
  invalid_request: "invalid",
  upstream_client_error: "invalid", // non-auth 4xx merges into Invalid Requests
  configuration: "configuration",
  circuit_open: "circuit",
  client_disconnect: "disconnect",
};

// Guardrail_type (from failure_scan by_guardrail) → catalog id.
const GUARDRAIL_TO_CLUSTER: Record<string, string> = {
  prompt_injection: "prompt_injection",
  content_moderation: "content_moderation",
  pii: "pii",
  keyword_blocking: "keyword_blocking",
  max_input_tokens: "max_input_tokens",
  custom_regex: "other",
};

// ── Thresholds (tuned to avoid noise on small orgs) ───────────────────────────
const MIN_COUNT_FLOOR = 5; // a cluster needs at least this many failures to escalate
const SPIKE_PCT = 100; // period-over-period jump that reads as a spike
const DOMINANT_SHARE_PCT = 40; // one cluster owning this share of failures → critical
const CRITICAL_MIN_COUNT = 25; // ...only when it's also this large in absolute terms
const TREND_FLAT_PCT = 10; // |delta| under this reads as "flat"
const MAX_CLUSTERS = 12;

const SEVERITY_RANK: Record<FailureSeverity, number> = {
  critical: 2,
  warning: 1,
  info: 0,
};

/** Percent change prev→cur, or null when there's no positive baseline to divide by. */
function deltaPct(cur: number, prev: number): number | null {
  if (prev <= 0) return null;
  return ((cur - prev) / prev) * 100;
}

/** Accumulator while merging one-or-more signals into a single catalog cluster. */
interface Accum {
  count_cur: number;
  count_prev: number;
  top_provider: string | null;
  top_model: string | null;
  models_affected: number;
  best: number; // count_cur of the contributor that owns top_provider/top_model
}

/** Fold one raw row into the accumulator for its cluster (creating it if new). */
function fold(
  acc: Map<string, Accum>,
  clusterId: string,
  row: { count_cur: number; count_prev: number; top_provider: string | null; top_model: string | null; models_affected: number },
): void {
  const cur = acc.get(clusterId);
  if (!cur) {
    acc.set(clusterId, {
      count_cur: row.count_cur,
      count_prev: row.count_prev,
      top_provider: row.top_provider,
      top_model: row.top_model,
      models_affected: row.models_affected,
      best: row.count_cur,
    });
    return;
  }
  cur.count_cur += row.count_cur;
  cur.count_prev += row.count_prev;
  // models_affected can't be unioned across signals without the raw rows; use the
  // max as a safe lower bound (documented). The representative provider/model comes
  // from the largest single contributor, with a deterministic name tiebreak.
  cur.models_affected = Math.max(cur.models_affected, row.models_affected);
  if (row.count_cur > cur.best || (row.count_cur === cur.best && (row.top_model ?? "") < (cur.top_model ?? ""))) {
    cur.best = row.count_cur;
    cur.top_provider = row.top_provider;
    cur.top_model = row.top_model;
  }
}

/** Compute a cluster's severity from its base + volume/spike/dominance rules. */
function severityFor(
  def: ClusterDef,
  count: number,
  sharePct: number,
  delta: number | null,
): FailureSeverity {
  if (def.inherentlyCritical) return "critical";
  // A cluster that dominates the failure mix (and is materially large) is critical.
  if (sharePct >= DOMINANT_SHARE_PCT && count >= CRITICAL_MIN_COUNT) return "critical";
  let sev = def.baseSeverity;
  // A sharp spike bumps an info cluster up to warning.
  if (sev === "info" && count >= MIN_COUNT_FLOOR && delta != null && delta >= SPIKE_PCT) {
    sev = "warning";
  }
  return sev;
}

/**
 * Build the ranked failure-cluster list. Pure — same inputs always produce the
 * same output. Empty/low-volume orgs return [].
 *
 * `includeGuardrails` is false when a dimension filter (env/feature) is active,
 * because guardrail_violations carry no metadata and can't be filtered the same
 * way — surfacing them there would mismatch the scoped view.
 */
export function buildFailureClusters(
  scan: FailureScan,
  _range: RangeKey,
  includeGuardrails = true,
): FailureCluster[] {
  const acc = new Map<string, Accum>();

  for (const row of scan.by_signal) {
    fold(acc, SIGNAL_TO_CLUSTER[row.key] ?? "other", row);
  }
  if (includeGuardrails) {
    for (const row of scan.by_guardrail) {
      fold(acc, GUARDRAIL_TO_CLUSTER[row.key] ?? "other", row);
    }
  }
  if (scan.hallucination.count_cur > 0 || scan.hallucination.count_prev > 0) {
    fold(acc, "hallucination", scan.hallucination);
  }

  const totalCur = scan.totals.failures_cur;
  const out: FailureCluster[] = [];

  for (const [clusterId, a] of acc) {
    if (a.count_cur <= 0) continue; // only surface clusters active in the current window
    const def = CLUSTER_CATALOG[clusterId] ?? CLUSTER_CATALOG.other;
    const delta = deltaPct(a.count_cur, a.count_prev);
    const share = totalCur > 0 ? (a.count_cur / totalCur) * 100 : 0;
    const severity = severityFor(def, a.count_cur, share, delta);
    const trend: FailureTrend =
      delta == null || Math.abs(delta) < TREND_FLAT_PCT ? "flat" : delta > 0 ? "up" : "down";
    out.push({
      id: `cluster:${def.id}`,
      title: def.title,
      severity,
      count: a.count_cur,
      delta_pct: delta == null ? null : Math.round(delta * 10) / 10,
      trend,
      root_cause: def.rootCause,
      suggested_fix: def.suggestedFix,
      top_provider: a.top_provider,
      top_model: a.top_model,
      models_affected: a.models_affected,
      share_pct: Math.round(share),
    });
  }

  // Rank: severity desc, then current count desc, then id for a stable tiebreak.
  out.sort((x, y) => {
    const s = SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity];
    if (s !== 0) return s;
    if (y.count !== x.count) return y.count - x.count;
    return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
  });
  return out.slice(0, MAX_CLUSTERS);
}
