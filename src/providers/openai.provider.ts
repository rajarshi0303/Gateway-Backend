import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import type {
  GatewayChatRequest,
  GatewayChatResponse,
  GatewayProvider,
} from "./types";

export const openaiProvider: GatewayProvider = {
  name: "openai",

  async chat(req: GatewayChatRequest, apiKey: string): Promise<GatewayChatResponse> {
    const openai = createOpenAI({ apiKey });

    const t0 = Date.now();
    const result = await generateText({
      model: openai.chat(req.model),
      messages: req.messages,
      temperature: req.temperature,
      maxOutputTokens: req.maxOutputTokens,
    });
    const latencyMs = Date.now() - t0;

    return {
      text: result.text,
      model: req.model,
      provider: "openai",
      usage: {
        inputTokens: result.usage.inputTokens ?? 0,
        outputTokens: result.usage.outputTokens ?? 0,
        totalTokens: result.usage.totalTokens ?? 0,
      },
      finishReason: result.finishReason,
      latencyMs,
    };
  },
};
