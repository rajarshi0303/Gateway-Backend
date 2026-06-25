import type { Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The orchestrator's external seams: adapter resolution, the org key fetch, the
// upstream HTTP call (fetchWithRetry), and the circuit breaker. The per-attempt
// deadline (createAttemptDeadline) and the rate-limit helpers stay real.
vi.mock("../providers/registry", () => ({ selectAdapter: vi.fn() }));
vi.mock("../services/provider-keys.service", () => ({ getDecryptedProviderKey: vi.fn() }));
vi.mock("./fetch-retry", () => ({ fetchWithRetry: vi.fn() }));
vi.mock("./circuit-breaker", () => ({
  isOpen: vi.fn().mockReturnValue(false),
  recordFailure: vi.fn(),
  recordSuccess: vi.fn(),
}));

import { selectAdapter } from "../providers/registry";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { fetchWithRetry } from "./fetch-retry";
import { isOpen, recordFailure, recordSuccess } from "./circuit-breaker";
import { ProviderValidationError } from "../providers/types";
import type { ProviderAdapter, ProviderId } from "../providers/types";
import {
  buildAttemptList,
  executeWithFallback,
  extractReliabilityConfig,
  pickProviderOverride,
  type AttemptCtx,
  type AttemptFailure,
  type ReliabilityConfig,
} from "./fallback";

const mockedSelect = vi.mocked(selectAdapter);
const mockedGetKey = vi.mocked(getDecryptedProviderKey);
const mockedFetch = vi.mocked(fetchWithRetry);
const mockedIsOpen = vi.mocked(isOpen);
const mockedRecordFailure = vi.mocked(recordFailure);
const mockedRecordSuccess = vi.mocked(recordSuccess);

// A minimal adapter: only id + buildUpstream are exercised by the orchestrator.
function makeAdapter(id: ProviderId): ProviderAdapter {
  return {
    id,
    buildUpstream: vi.fn(() => ({ url: `https://${id}`, headers: {}, body: "{}" })),
  } as unknown as ProviderAdapter;
}

// Register a model→adapter mapping for selectAdapter (keyed by provider+model).
function registerAdapters(map: Record<string, ProviderAdapter | null>) {
  mockedSelect.mockImplementation((model: string, provider?: ProviderId) => {
    const adapter = map[`${provider ?? ""}:${model}`] ?? map[model] ?? null;
    if (!adapter) return null;
    return { adapter, providerModel: model };
  });
}

afterEach(() => {
  vi.clearAllMocks();
  mockedIsOpen.mockReturnValue(false); // restore default after clearAllMocks
});

// ---- Pure helpers --------------------------------------------------------

describe("pickProviderOverride", () => {
  it("returns the sole provider_options key as the override", () => {
    expect(pickProviderOverride({ model: "x", provider_options: { anthropic: {} } } as never)).toBe(
      "anthropic",
    );
  });
  it("returns undefined when provider_options is absent", () => {
    expect(pickProviderOverride({ model: "x" } as never)).toBeUndefined();
  });
  it("returns undefined when provider_options has multiple keys (ambiguous)", () => {
    expect(
      pickProviderOverride({ model: "x", provider_options: { openai: {}, anthropic: {} } } as never),
    ).toBeUndefined();
  });
});

describe("extractReliabilityConfig", () => {
  it("strips gateway-only fallback/retry/timeout off the forwarded body", () => {
    const { cleanBody, config } = extractReliabilityConfig({
      model: "gpt-4o",
      messages: [],
      fallback: { enabled: true, targets: [] },
      retry: { maxAttempts: 2 },
      timeout: { totalMs: 1000 },
    } as never);
    expect("fallback" in cleanBody).toBe(false);
    expect("retry" in cleanBody).toBe(false);
    expect("timeout" in cleanBody).toBe(false);
    expect(cleanBody.model).toBe("gpt-4o");
    expect(config.retry?.maxAttempts).toBe(2);
    expect(config.timeout?.totalMs).toBe(1000);
  });
});

describe("buildAttemptList", () => {
  it("returns just the primary when fallback is not enabled", () => {
    const list = buildAttemptList("gpt-4o", "openai", {});
    expect(list).toEqual([{ provider: "openai", model: "gpt-4o", isPrimary: true }]);
  });

  it("appends enabled, well-formed targets after the primary", () => {
    const config: ReliabilityConfig = {
      fallback: {
        enabled: true,
        targets: [
          { provider: "anthropic", model: "claude-3-5-sonnet" },
          { provider: "openai", model: "gpt-4o-mini" },
        ],
      },
    };
    const list = buildAttemptList("gpt-4o", undefined, config);
    expect(list).toHaveLength(3);
    expect(list[0].isPrimary).toBe(true);
    expect(list[1]).toEqual({ provider: "anthropic", model: "claude-3-5-sonnet", isPrimary: false });
  });

  it("drops malformed targets (missing provider/model)", () => {
    const config = {
      fallback: { enabled: true, targets: [{ provider: "anthropic" }, { model: "x" }, null] },
    } as unknown as ReliabilityConfig;
    const list = buildAttemptList("gpt-4o", undefined, config);
    expect(list).toHaveLength(1); // only the primary survives
  });

  it("caps the target list at the maximum (extras dropped)", () => {
    const targets = Array.from({ length: 8 }, (_, i) => ({ provider: "openai", model: `m${i}` }));
    const list = buildAttemptList("gpt-4o", undefined, {
      fallback: { enabled: true, targets },
    } as ReliabilityConfig);
    // 1 primary + capped 5 targets = 6.
    expect(list).toHaveLength(6);
  });
});

// ---- executeWithFallback orchestration -----------------------------------

function makeCtx(): AttemptCtx {
  return {
    resolvedProvider: "openai",
    resolvedModel: "",
    upstreamStartMs: null,
    alreadyLoggedTerminalFailure: false,
    retryEvents: [],
  };
}

function run(args: {
  primaryModel: string;
  override?: ProviderId;
  config?: ReliabilityConfig;
  ctx: AttemptCtx;
  logIntermediate?: (f: AttemptFailure) => void;
}) {
  const attempts = buildAttemptList(args.primaryModel, args.override, args.config ?? {});
  return executeWithFallback({
    attempts,
    cleanBody: { model: args.primaryModel, messages: [] } as never,
    controller: new AbortController(),
    req: { headers: {} } as unknown as Request,
    orgId: "org_1",
    ctx: args.ctx,
    logIntermediate: args.logIntermediate ?? vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  });
}

describe("executeWithFallback — primary preflight failures", () => {
  it("returns a 400 unknown_model preflight when the primary model is unresolvable", async () => {
    registerAdapters({});
    const res = await run({ primaryModel: "made-up", ctx: makeCtx() });
    expect(res).toMatchObject({ kind: "preflight", status: 400, code: "unknown_model" });
  });

  it("returns a 400 missing_provider_key preflight when the org has no key", async () => {
    registerAdapters({ "gpt-4o": makeAdapter("openai") });
    mockedGetKey.mockResolvedValue(null);
    const res = await run({ primaryModel: "gpt-4o", ctx: makeCtx() });
    expect(res).toMatchObject({ kind: "preflight", status: 400, code: "missing_provider_key" });
  });
});

describe("executeWithFallback — primary success", () => {
  it("returns the upstream response, records breaker success, and updates ctx", async () => {
    const adapter = makeAdapter("openai");
    registerAdapters({ "gpt-4o": adapter });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch.mockResolvedValue(new Response("{}", { status: 200 }));

    const ctx = makeCtx();
    const res = await run({ primaryModel: "gpt-4o", ctx });

    expect(res).toMatchObject({ kind: "response", providerModel: "gpt-4o" });
    expect((res as { adapter: ProviderAdapter }).adapter).toBe(adapter);
    expect(mockedRecordSuccess).toHaveBeenCalledWith("openai");
    expect(ctx.resolvedProvider).toBe("openai");
    expect(ctx.resolvedModel).toBe("gpt-4o");
    expect(ctx.upstreamStartMs).not.toBeNull();
  });
});

describe("executeWithFallback — terminal upstream errors (no fallback)", () => {
  it("returns a 401 verbatim without tripping the breaker (config error, reachable)", async () => {
    registerAdapters({ "gpt-4o": makeAdapter("openai") });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch.mockResolvedValue(new Response("unauthorized", { status: 401 }));

    const res = await run({ primaryModel: "gpt-4o", ctx: makeCtx() });

    expect(res).toMatchObject({ kind: "response" });
    expect((res as { upstream: Response }).upstream.status).toBe(401);
    expect(mockedRecordFailure).not.toHaveBeenCalled();
  });

  it("returns a 500 verbatim and trips the breaker (genuine upstream failure)", async () => {
    registerAdapters({ "gpt-4o": makeAdapter("openai") });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch.mockResolvedValue(new Response("boom", { status: 500 }));

    const res = await run({ primaryModel: "gpt-4o", ctx: makeCtx() });

    expect((res as { upstream: Response }).upstream.status).toBe(500);
    expect(mockedRecordFailure).toHaveBeenCalledWith("openai");
  });
});

describe("executeWithFallback — failover", () => {
  const fallbackConfig: ReliabilityConfig = {
    fallback: { enabled: true, targets: [{ provider: "anthropic", model: "claude-3-5-sonnet" }] },
  };

  it("fails over from a primary 503 to a healthy secondary and logs the intermediate failure", async () => {
    const primary = makeAdapter("openai");
    const secondary = makeAdapter("anthropic");
    registerAdapters({ "gpt-4o": primary, "claude-3-5-sonnet": secondary });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch
      .mockResolvedValueOnce(new Response("overloaded", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const logIntermediate = vi.fn();
    const res = await run({
      primaryModel: "gpt-4o",
      config: fallbackConfig,
      ctx: makeCtx(),
      logIntermediate,
    });

    expect(res).toMatchObject({ kind: "response", providerModel: "claude-3-5-sonnet" });
    expect((res as { adapter: ProviderAdapter }).adapter).toBe(secondary);
    expect(logIntermediate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", providerStatusCode: 503, errorType: "upstream_error" }),
    );
    expect(mockedRecordFailure).toHaveBeenCalledWith("openai"); // 5xx trips the breaker
    expect(mockedRecordSuccess).toHaveBeenCalledWith("anthropic"); // secondary recovered
  });

  it("fails over on a primary network error, then succeeds on the secondary", async () => {
    registerAdapters({ "gpt-4o": makeAdapter("openai"), "claude-3-5-sonnet": makeAdapter("anthropic") });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch
      .mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const logIntermediate = vi.fn();
    const res = await run({
      primaryModel: "gpt-4o",
      config: fallbackConfig,
      ctx: makeCtx(),
      logIntermediate,
    });

    expect(res).toMatchObject({ kind: "response", providerModel: "claude-3-5-sonnet" });
    expect(logIntermediate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", errorType: "network_error" }),
    );
  });

  it("skips an open-breaker fallback target (with more targets) and logs circuit_open", async () => {
    const primary = makeAdapter("openai");
    const secondary = makeAdapter("anthropic");
    const tertiary = makeAdapter("openai");
    registerAdapters({
      "openai:gpt-4o": primary,
      "anthropic:claude-3-5-sonnet": secondary,
      "openai:gpt-4o-mini": tertiary,
      "gpt-4o": primary,
      "claude-3-5-sonnet": secondary,
      "gpt-4o-mini": tertiary,
    });
    mockedGetKey.mockResolvedValue("sk-key");
    // Primary 503 fails over; the anthropic secondary's breaker is open → skip;
    // the third target answers 200.
    mockedIsOpen.mockImplementation((id: ProviderId) => id === "anthropic");
    mockedFetch
      .mockResolvedValueOnce(new Response("overloaded", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const logIntermediate = vi.fn();
    const res = await run({
      primaryModel: "gpt-4o",
      override: "openai",
      config: {
        fallback: {
          enabled: true,
          targets: [
            { provider: "anthropic", model: "claude-3-5-sonnet" },
            { provider: "openai", model: "gpt-4o-mini" },
          ],
        },
      },
      ctx: makeCtx(),
      logIntermediate,
    });

    expect(res).toMatchObject({ kind: "response", providerModel: "gpt-4o-mini" });
    expect(logIntermediate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic", errorType: "circuit_open" }),
    );
  });

  it("surfaces the real upstream failure when every later target is skipped (missing key)", async () => {
    registerAdapters({
      "openai:gpt-4o": makeAdapter("openai"),
      "anthropic:claude-3-5-sonnet": makeAdapter("anthropic"),
      "gpt-4o": makeAdapter("openai"),
      "claude-3-5-sonnet": makeAdapter("anthropic"),
    });
    // Primary has a key (503 → failover); the fallback target has NO key → skip.
    mockedGetKey.mockImplementation(async ({ provider }: { provider: ProviderId }) =>
      provider === "openai" ? "sk-key" : null,
    );
    mockedFetch.mockResolvedValueOnce(new Response("overloaded", { status: 503 }));

    const ctx = makeCtx();
    const res = await run({
      primaryModel: "gpt-4o",
      override: "openai",
      config: {
        fallback: { enabled: true, targets: [{ provider: "anthropic", model: "claude-3-5-sonnet" }] },
      },
      ctx,
    });

    // The chain exhausted by a skip surfaces the primary's real 503, flagged so
    // the route's terminal log doesn't double-count it.
    expect(res).toMatchObject({ kind: "response", providerModel: "gpt-4o" });
    expect((res as { upstream: Response }).upstream.status).toBe(503);
    expect(ctx.alreadyLoggedTerminalFailure).toBe(true);
  });
});

describe("executeWithFallback — ProviderValidationError handling", () => {
  it("propagates a primary buildUpstream validation error (no fallback masking)", async () => {
    const adapter = makeAdapter("anthropic");
    (adapter.buildUpstream as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new ProviderValidationError("system-only message");
    });
    registerAdapters({ "claude-3-5-sonnet": adapter });
    mockedGetKey.mockResolvedValue("sk-key");

    await expect(
      run({ primaryModel: "claude-3-5-sonnet", ctx: makeCtx() }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
  });

  it("skips a fallback target whose buildUpstream throws a validation error and continues", async () => {
    const primary = makeAdapter("openai");
    const badSecondary = makeAdapter("anthropic");
    (badSecondary.buildUpstream as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new ProviderValidationError("incompatible request for anthropic");
    });
    registerAdapters({
      "openai:gpt-4o": primary,
      "anthropic:claude-3-5-sonnet": badSecondary,
      "openai:gpt-4o-mini": primary,
      "gpt-4o": primary,
      "claude-3-5-sonnet": badSecondary,
      "gpt-4o-mini": primary,
    });
    mockedGetKey.mockResolvedValue("sk-key");
    mockedFetch
      .mockResolvedValueOnce(new Response("overloaded", { status: 503 })) // primary fails over
      .mockResolvedValueOnce(new Response("{}", { status: 200 })); // third target ok

    const logIntermediate = vi.fn();
    const res = await run({
      primaryModel: "gpt-4o",
      override: "openai",
      config: {
        fallback: {
          enabled: true,
          targets: [
            { provider: "anthropic", model: "claude-3-5-sonnet" },
            { provider: "openai", model: "gpt-4o-mini" },
          ],
        },
      },
      ctx: makeCtx(),
      logIntermediate,
    });

    expect(res).toMatchObject({ kind: "response", providerModel: "gpt-4o-mini" });
    expect(logIntermediate).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: expect.stringContaining("fallback_skipped: invalid_request_error") }),
    );
  });
});
