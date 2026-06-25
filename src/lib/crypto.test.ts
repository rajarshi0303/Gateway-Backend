import { describe, expect, it } from "vitest";
import { decrypt, encrypt, makeKeyPreview } from "./crypto";

// ENCRYPTION_KEY is injected by vitest.config.ts (test.env) before this module
// loads, so crypto.ts's module-level KEY is valid.

describe("encrypt / decrypt roundtrip", () => {
  it("returns the original plaintext", () => {
    const plaintext = "sk-proj-some-secret-provider-key";
    expect(decrypt(encrypt(plaintext))).toBe(plaintext);
  });

  it("handles unicode and empty strings", () => {
    expect(decrypt(encrypt(""))).toBe("");
    const unicode = "🔐 clé secrète — 秘密鍵";
    expect(decrypt(encrypt(unicode))).toBe(unicode);
  });

  it("uses a fresh random IV per call (same input → different ciphertext)", () => {
    const a = encrypt("same-input");
    const b = encrypt("same-input");
    expect(a.iv).not.toBe(b.iv);
    expect(a.encrypted).not.toBe(b.encrypted);
    // Both still decrypt back to the original.
    expect(decrypt(a)).toBe("same-input");
    expect(decrypt(b)).toBe("same-input");
  });

  it("emits hex-encoded fields", () => {
    const payload = encrypt("hello");
    expect(payload.iv).toMatch(/^[0-9a-f]+$/);
    expect(payload.encrypted).toMatch(/^[0-9a-f]+$/);
    expect(payload.authTag).toMatch(/^[0-9a-f]+$/);
    // 12-byte IV → 24 hex chars.
    expect(payload.iv).toHaveLength(24);
  });
});

describe("decrypt authentication (GCM)", () => {
  it("throws when the auth tag is tampered with", () => {
    const payload = encrypt("secret");
    const badTag = payload.authTag.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect(() => decrypt({ ...payload, authTag: badTag })).toThrow();
  });

  it("throws when the ciphertext is tampered with", () => {
    const payload = encrypt("secret");
    const badCipher = payload.encrypted.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect(() => decrypt({ ...payload, encrypted: badCipher })).toThrow();
  });
});

describe("makeKeyPreview", () => {
  it("masks keys of length <= 8 entirely", () => {
    expect(makeKeyPreview("")).toBe("***");
    expect(makeKeyPreview("12345678")).toBe("***");
  });

  it("shows first 3 and last 4 chars for longer keys", () => {
    expect(makeKeyPreview("sk-proj-abcdefgh")).toBe("sk-...efgh");
    expect(makeKeyPreview("123456789")).toBe("123...6789");
  });
});
