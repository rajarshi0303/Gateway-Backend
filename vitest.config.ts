import { defineConfig } from "vitest/config";

// Vitest harness for the gateway. Tests are co-located as `src/**/*.test.ts`
// and run against the TypeScript source via esbuild (no ts-node / ts-jest).
//
// `test.env` injects a minimal, dummy environment so importing modules that
// transitively load `src/config/env.ts` (which Zod-validates process.env and
// calls process.exit(1) on failure, and `src/lib/crypto.ts` which reads
// ENCRYPTION_KEY at module load) succeeds. These values are NOT secrets — they
// only need to satisfy the env schema; no test makes a real network/DB call.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Enforces the no-real-network invariant: makes the default global `fetch`
    // throw, so any test that forgets to stub it fails loudly instead of opening
    // a real socket. See src/test-helpers/setup-network-guard.ts.
    setupFiles: ["./src/test-helpers/setup-network-guard.ts"],
    env: {
      NODE_ENV: "test",
      // 32 bytes as 64 hex chars (all-zero is valid hex for AES-256-GCM tests).
      ENCRYPTION_KEY: "0".repeat(64),
      SUPABASE_URL: "http://localhost",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
      CLERK_PUBLISHABLE_KEY: "pk_test",
      CLERK_SECRET_KEY: "sk_test",
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/test-helpers/**"],
      // The "text" table cosmetically omits some 100%-covered TS files (a known
      // vitest reporter quirk, same on v8 and istanbul). "json-summary" writes
      // coverage/coverage-summary.json with accurate per-file numbers — treat it
      // as the source of truth. No threshold gate yet (informational only).
      reporter: ["text", "json-summary"],
    },
  },
});
