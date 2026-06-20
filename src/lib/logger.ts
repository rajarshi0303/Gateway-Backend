// Structured, env-aware logger for the gateway.
//
// One tiny wrapper over `console` (no dependency) so the entire request journey
// can be reconstructed from logs alone — every step, decision, retry/fallback,
// error, and completion — correlated by org id + a gateway request id.
//
// Two renderers, selected once from NODE_ENV:
//   - dev  → human-readable bracketed lines:
//            [org:org_123][req:req_456][routing] INFO Selected provider — provider=openai model=gpt-5
//   - prod → one JSON object per line (indexable by log aggregators):
//            {"level":"info","org":"org_123","req":"req_456","step":"routing","msg":"Selected provider","provider":"openai","model":"gpt-5"}
//
// Invariants:
//   - NEVER throws. A logging failure must never affect a request (mirrors the
//     repo's best-effort logging rule). The whole emit path is wrapped + swallowed.
//   - Secret-safe. Callers pass identifiers/metrics only (never decrypted provider
//     keys, raw ag_live_ keys, message content, or matched PII values). A redaction
//     guard drops any field whose name looks like a secret, as defense-in-depth.
//   - undefined/null fields are omitted from output.

import { env } from "../config/env";

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

const isProd = env.NODE_ENV === "production";

// Field names that may carry a raw secret — dropped from output regardless of
// value. Exact-match (so a deliberately-safe field like `keyPreview` survives)
// plus a substring guard for the obvious offenders.
const SECRET_FIELD_NAMES = new Set([
  "authorization",
  "apikey",
  "api_key",
  "key",
  "token",
  "bearer",
  "password",
]);
function isSecretFieldName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_FIELD_NAMES.has(lower)) return true;
  return /secret|password/.test(lower);
}

// Drop null/undefined and any secret-looking field. Returns a fresh object.
function clean(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (isSecretFieldName(k)) continue;
    out[k] = v;
  }
  return out;
}

function fmtValue(v: string | number | boolean): string {
  const s = String(v);
  // Quote values with whitespace so dev lines stay greppable as k="a b".
  return /\s/.test(s) ? `"${s}"` : s;
}

function consoleFor(level: LogLevel): (line: string) => void {
  if (level === "error") return console.error;
  if (level === "warn") return console.warn;
  return console.log;
}

function emit(level: LogLevel, base: LogFields, step: string, msg: string, fields?: LogFields): void {
  try {
    const all = clean({ ...base, ...(fields ?? {}) });
    const { org, req, ...rest } = all as LogFields & { org?: unknown; req?: unknown };

    if (isProd) {
      // Stable leading keys, then any remaining context/call fields.
      consoleFor(level)(
        JSON.stringify({ level, org, req, step, msg, ...rest }),
      );
      return;
    }

    const tag =
      (org != null ? `[org:${org}]` : "") +
      (req != null ? `[req:${req}]` : "") +
      `[${step}]`;
    const fieldStr = Object.entries(rest)
      .map(([k, v]) => `${k}=${fmtValue(v as string | number | boolean)}`)
      .join(" ");
    consoleFor(level)(
      `${tag} ${level.toUpperCase()} ${msg}${fieldStr ? ` — ${fieldStr}` : ""}`,
    );
  } catch {
    // Logging must never throw into the request path. Swallow.
  }
}

export interface StepLogger {
  info(step: string, msg: string, fields?: LogFields): void;
  warn(step: string, msg: string, fields?: LogFields): void;
  error(step: string, msg: string, fields?: LogFields): void;
  // Returns a new logger with `extra` merged into the bound context (e.g. add
  // provider/model once routing resolves them). Does not mutate the parent.
  child(extra: LogFields): StepLogger;
}

function makeLogger(base: LogFields): StepLogger {
  return {
    info: (step, msg, fields) => emit("info", base, step, msg, fields),
    warn: (step, msg, fields) => emit("warn", base, step, msg, fields),
    error: (step, msg, fields) => emit("error", base, step, msg, fields),
    child: (extra) => makeLogger({ ...base, ...clean(extra) }),
  };
}

// Per-request logger. org + req are rendered as the leading [org:..][req:..]
// brackets (dev) / top-level keys (prod); any extra context is merged as fields.
export function createRequestLogger(
  ctx: { org: string; req: string } & LogFields,
): StepLogger {
  return makeLogger(clean(ctx));
}

// Context-free logger for background jobs / startup (no org/req correlation).
export function createLogger(ctx: LogFields = {}): StepLogger {
  return makeLogger(clean(ctx));
}
