import { beforeEach } from "vitest";

// Test-time network guard (enforces the CLAUDE.md invariant: tests never touch
// real OpenAI / Anthropic / Supabase / Clerk — $0 cost, zero external network).
//
// Registered as a Vitest `setupFiles` entry, so this runs before every test
// file. It installs a landmine as the DEFAULT global `fetch`: any test that
// reaches an un-stubbed `fetch` (i.e. forgot to `vi.stubGlobal("fetch", ...)`,
// or mock `fetchWithRetry` / the service layer) throws loudly instead of opening
// a real socket. Tests that need an upstream call stub `fetch` themselves, which
// transparently overrides this baseline for their scope; `vi.unstubAllGlobals()`
// (or the next file's setup) restores the guard.
//
// Re-applied in `beforeEach` so a leaked stub from a prior test, or a test that
// unstubs back to a real fetch, can't expose the network to the next test.
//
// Excluded from the tsc build + coverage (src/test-helpers/**).

// Returns a REJECTED promise (not a sync throw) so it matches `fetch`'s contract:
// callers `await` it and handle it exactly as they would a real network failure
// (e.g. fetchWithRetry's try/catch), and tests assert with `.rejects`.
export function networkGuard(): Promise<never> {
  return Promise.reject(
    new Error(
      "Blocked real network call: a test invoked the un-stubbed global `fetch`. " +
        "Tests must run with $0 provider cost and zero external network. Stub it " +
        'with `vi.stubGlobal("fetch", vi.fn())` (or mock `fetchWithRetry` / the ' +
        "service layer) before exercising any upstream call.",
    ),
  );
}

beforeEach(() => {
  globalThis.fetch = networkGuard as unknown as typeof fetch;
});
