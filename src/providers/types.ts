export type ProviderName = "openai";

export interface GatewayMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface GatewayChatRequest {
  model: string;
  messages: GatewayMessage[];
  temperature?: number;
  maxOutputTokens?: number;
}

export interface GatewayUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface GatewayChatResponse {
  text: string;
  model: string;
  provider: ProviderName;
  usage: GatewayUsage;
  finishReason: string;
  latencyMs: number;
}

export interface GatewayProvider {
  readonly name: ProviderName;
  chat(req: GatewayChatRequest, apiKey: string): Promise<GatewayChatResponse>;
}
