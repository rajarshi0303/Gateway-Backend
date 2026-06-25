import { describe, expect, it } from "vitest";
import { extractRoutingConfig, ROUTING_GOALS } from "./extract-routing";

// Pure envelope-stripper. The `routing` key must never reach the provider
// (OpenAI rejects unknown top-level fields); everything else passes through.

describe("extractRoutingConfig", () => {
  it("pulls the routing envelope off the body and returns it separately", () => {
    const body = {
      model: "auto",
      messages: [{ role: "user", content: "hi" }],
      routing: { goal: "cheapest" as const, task: "summarize" },
    };
    const { cleanBody, routing } = extractRoutingConfig(body as never);

    expect(routing).toEqual({ goal: "cheapest", task: "summarize" });
    // The forwarded body no longer carries `routing`...
    expect((cleanBody as Record<string, unknown>).routing).toBeUndefined();
    // ...but every other field is preserved verbatim.
    expect(cleanBody.model).toBe("auto");
    expect((cleanBody as Record<string, unknown>).messages).toEqual([
      { role: "user", content: "hi" },
    ]);
  });

  it("defaults to an empty routing config when the envelope is absent", () => {
    const { cleanBody, routing } = extractRoutingConfig({
      model: "gpt-4o",
      messages: [],
    } as never);
    expect(routing).toEqual({});
    expect(cleanBody.model).toBe("gpt-4o");
  });

  it("exposes the four supported routing goals", () => {
    expect(ROUTING_GOALS).toEqual(["cheapest", "fastest", "best_quality", "balanced"]);
  });
});
