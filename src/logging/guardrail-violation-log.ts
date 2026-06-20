import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { runBackgroundTask } from "../lib/background-tasks";
import type { Violation } from "../guardrails/types";

const log = createLogger();

export interface GuardrailViolationLogEntry {
  orgId: string;
  requestId: string;
  model: string | null;
  provider: string | null;
  violations: Violation[];
}

// Best-effort insert of all violations for a request. Never throws to the
// caller. PRIVACY: `reason` is already redacted by the plugins (counts/types/
// labels only) — do not add raw content here.
async function insertViolations(entry: GuardrailViolationLogEntry): Promise<void> {
  if (entry.violations.length === 0) return;

  const rows = entry.violations.map((v) => ({
    clerk_org_id: entry.orgId,
    request_id: entry.requestId,
    guardrail_type: v.guardrailType,
    phase: v.phase,
    action: v.action,
    reason: v.reason,
    model: entry.model,
    provider: entry.provider,
  }));

  const { error } = await supabase.from("guardrail_violations").insert(rows);
  if (error) throw error;
}

// Fire-and-forget: schedule the violation insert off the request hot path.
// Mirrors logRequestInBackground — logging must never fail or delay the user's
// request.
export function logGuardrailViolationsInBackground(
  entry: GuardrailViolationLogEntry,
): void {
  if (entry.violations.length === 0) return;
  runBackgroundTask(
    () => insertViolations(entry),
    (err) => log.error("guardrail", "Failed to log guardrail violations", { error: err instanceof Error ? err.message : String(err) }),
  );
}
