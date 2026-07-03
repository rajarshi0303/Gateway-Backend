import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Per-org Hallucination Detection config service. Contract:
//   - getActiveHallucinationConfig: hot-path read, 60s cache, fails CLOSED (null)
//     on error, only returns a config when enabled + a valid sample_rate
//   - getHallucinationSettings: dashboard read, defaults when no row
//   - upsertHallucinationSettings: writes + invalidates the hot-path cache
// Supabase is the only external seam — mocked here.

vi.mock("../config/supabase", () => ({ supabase: { from: vi.fn() } }));

import {
  getActiveHallucinationConfig,
  getHallucinationSettings,
  upsertHallucinationSettings,
} from "./hallucination.service";
import { supabase } from "../config/supabase";

const mockedSupabase = vi.mocked(supabase);

// Wire a maybeSingle read: from().select().eq().maybeSingle() → { data, error }.
function wireRead(result: { data: unknown; error: { message: string } | null }) {
  mockedSupabase.from.mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue(result),
      }),
    }),
  } as never);
}

// Wire an upsert: from().upsert().select().single() → { data, error }.
function wireUpsert(result: { data: unknown; error: { message: string } | null }) {
  const single = vi.fn().mockResolvedValue(result);
  const upsertSpy = vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ single }) });
  mockedSupabase.from.mockReturnValue({ upsert: upsertSpy } as never);
  return upsertSpy;
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("getActiveHallucinationConfig", () => {
  it("returns the config when enabled with a valid sample rate", async () => {
    wireRead({ data: { enabled: true, sample_rate: 25 }, error: null });

    const cfg = await getActiveHallucinationConfig("org_active_1");

    expect(cfg).toEqual({ enabled: true, sampleRate: 25 });
  });

  it("returns null when disabled", async () => {
    wireRead({ data: { enabled: false, sample_rate: 10 }, error: null });

    expect(await getActiveHallucinationConfig("org_active_2")).toBeNull();
  });

  it("returns null when no row exists for the org", async () => {
    wireRead({ data: null, error: null });

    expect(await getActiveHallucinationConfig("org_active_3")).toBeNull();
  });

  it("fails closed (null) on a lookup error and does not cache it", async () => {
    wireRead({ data: null, error: { message: "db down" } });

    expect(await getActiveHallucinationConfig("org_active_4")).toBeNull();
    // Error not cached → a follow-up retries the DB.
    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);
    await getActiveHallucinationConfig("org_active_4");
    expect(mockedSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("caches a successful read for the TTL (no second DB hit)", async () => {
    wireRead({ data: { enabled: true, sample_rate: 50 }, error: null });

    await getActiveHallucinationConfig("org_cache_1");
    await getActiveHallucinationConfig("org_cache_1");

    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);
  });
});

describe("getHallucinationSettings", () => {
  it("returns defaults when no row exists", async () => {
    wireRead({ data: null, error: null });

    expect(await getHallucinationSettings("org_s1")).toEqual({
      enabled: false,
      sampleRate: 10,
    });
  });

  it("returns the stored settings", async () => {
    wireRead({ data: { enabled: true, sample_rate: 5 }, error: null });

    expect(await getHallucinationSettings("org_s2")).toEqual({
      enabled: true,
      sampleRate: 5,
    });
  });
});

describe("upsertHallucinationSettings", () => {
  it("persists the settings and invalidates the hot-path cache", async () => {
    // Prime the cache.
    wireRead({ data: { enabled: true, sample_rate: 10 }, error: null });
    await getActiveHallucinationConfig("org_up_1");
    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);

    // Upsert to a new rate.
    const upsertSpy = wireUpsert({ data: { enabled: true, sample_rate: 100 }, error: null });
    const saved = await upsertHallucinationSettings({
      orgId: "org_up_1",
      userId: "user_1",
      enabled: true,
      sampleRate: 100,
    });
    expect(saved).toEqual({ enabled: true, sampleRate: 100 });
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({ clerk_org_id: "org_up_1", enabled: true, sample_rate: 100 }),
      { onConflict: "clerk_org_id" },
    );

    // Cache was invalidated → next active read hits the DB again (now 3rd from()).
    wireRead({ data: { enabled: true, sample_rate: 100 }, error: null });
    const cfg = await getActiveHallucinationConfig("org_up_1");
    expect(cfg).toEqual({ enabled: true, sampleRate: 100 });
    expect(mockedSupabase.from).toHaveBeenCalledTimes(3);
  });
});
