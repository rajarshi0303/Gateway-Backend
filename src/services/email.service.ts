import { Resend } from "resend";
import { env } from "../config/env";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Thin Resend wrapper for budget alert emails. Email is strictly best-effort:
// budget enforcement (blocking / fallback / spend tracking) must NEVER depend on
// email delivery. A missing API key or a Resend failure logs and returns — it
// never throws into the budget-processing path.

// Lazily constructed so the process starts fine without Resend configured.
let client: Resend | null = null;
let warnedMissingConfig = false;

function getClient(): Resend | null {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) {
    if (!warnedMissingConfig) {
      log.warn("email", "Resend not configured — skipping email", {});
      warnedMissingConfig = true;
    }
    return null;
  }
  if (!client) client = new Resend(env.RESEND_API_KEY);
  return client;
}

/**
 * Send a budget alert email to one or more recipients. Best-effort: returns
 * silently when Resend is unconfigured, and swallows (logs) any send error.
 */
export async function sendBudgetAlertEmail(params: {
  to: string[];
  subject: string;
  html: string;
}): Promise<void> {
  if (params.to.length === 0) return;
  const resend = getClient();
  if (!resend) return;

  try {
    const { error } = await resend.emails.send({
      from: env.RESEND_FROM_EMAIL!,
      to: params.to,
      subject: params.subject,
      html: params.html,
    });
    if (error) {
      log.error("email", "Failed to send budget alert email", { error: error.message });
    }
  } catch (err) {
    log.error("email", "Unexpected error sending budget alert email", { error: err instanceof Error ? err.message : String(err) });
  }
}
