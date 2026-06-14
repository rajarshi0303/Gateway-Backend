// Pull the gateway-only `routing` envelope off the request body — mirrors
// extractReliabilityConfig in src/lib/fallback.ts. cleanBody is what every
// upstream attempt forwards; providers must never see `routing` (OpenAI rejects
// unknown top-level fields). The envelope only drives `model: "auto"` resolution
// in the routing engine.
import type { OpenAIShapedRequest } from "../providers/types";

export const ROUTING_GOALS = [
  "cheapest",
  "fastest",
  "best_quality",
  "balanced",
] as const;

export type RoutingGoal = (typeof ROUTING_GOALS)[number];

export interface RoutingConfig {
  goal?: RoutingGoal;
  // Caller-supplied task label (e.g. "code_generation", "summarization"). Used
  // only to match org routing rules; the gateway never classifies it.
  task?: string;
}

export function extractRoutingConfig(body: OpenAIShapedRequest): {
  cleanBody: OpenAIShapedRequest;
  routing: RoutingConfig;
} {
  const { routing, ...rest } = body as OpenAIShapedRequest & {
    routing?: RoutingConfig;
  };
  return { cleanBody: rest as OpenAIShapedRequest, routing: routing ?? {} };
}
