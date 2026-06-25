import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GATEWAY_KEY_PREFIX,
  generateGatewayKey,
  hashGatewayKey,
  isGatewayKey,
} from "./gateway-keys";

describe("generateGatewayKey", () => {
  it("produces a raw key with the ag_live_ prefix and a base64url remainder", () => {
    const { raw } = generateGatewayKey();
    expect(raw.startsWith(GATEWAY_KEY_PREFIX)).toBe(true);
    const remainder = raw.slice(GATEWAY_KEY_PREFIX.length);
    // base64url alphabet only (no +, /, or = padding).
    expect(remainder).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("derives prefix (first 12 chars), last4, and the SHA-256 hash from raw", () => {
    const key = generateGatewayKey();
    expect(key.prefix).toBe(key.raw.slice(0, 12));
    expect(key.last4).toBe(key.raw.slice(-4));
    expect(key.hash).toBe(hashGatewayKey(key.raw));
  });

  it("generates a distinct raw key on each call", () => {
    const a = generateGatewayKey();
    const b = generateGatewayKey();
    expect(a.raw).not.toBe(b.raw);
    expect(a.hash).not.toBe(b.hash);
  });
});

describe("hashGatewayKey", () => {
  it("is deterministic and matches a known SHA-256 fixture", () => {
    const raw = "ag_live_example";
    const expected = createHash("sha256").update(raw).digest("hex");
    expect(hashGatewayKey(raw)).toBe(expected);
    // Stable across calls.
    expect(hashGatewayKey(raw)).toBe(hashGatewayKey(raw));
  });

  it("produces different hashes for different inputs", () => {
    expect(hashGatewayKey("ag_live_a")).not.toBe(hashGatewayKey("ag_live_b"));
  });
});

describe("isGatewayKey", () => {
  it("is true only for tokens with the ag_live_ prefix", () => {
    expect(isGatewayKey("ag_live_abc123")).toBe(true);
    expect(isGatewayKey(generateGatewayKey().raw)).toBe(true);
  });

  it("is false for non-gateway tokens and empty strings", () => {
    expect(isGatewayKey("sk-proj-abc")).toBe(false);
    expect(isGatewayKey("ag_test_abc")).toBe(false);
    expect(isGatewayKey("")).toBe(false);
  });
});
