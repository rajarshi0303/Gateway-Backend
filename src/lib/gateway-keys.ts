import crypto from "node:crypto";

export const GATEWAY_KEY_PREFIX = "ag_live_";
const RANDOM_BYTES = 32;

export interface GeneratedGatewayKey {
  raw: string;
  hash: string;
  prefix: string;
  last4: string;
}

export function generateGatewayKey(): GeneratedGatewayKey {
  const random = crypto.randomBytes(RANDOM_BYTES).toString("base64url");
  const raw = `${GATEWAY_KEY_PREFIX}${random}`;
  return {
    raw,
    hash: hashGatewayKey(raw),
    prefix: raw.slice(0, 12),
    last4: raw.slice(-4),
  };
}

export function hashGatewayKey(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function isGatewayKey(token: string): boolean {
  return token.startsWith(GATEWAY_KEY_PREFIX);
}
