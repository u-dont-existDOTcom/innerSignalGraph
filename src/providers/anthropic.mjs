import { ProviderError } from "../core/errors.mjs";
import { redactProviderKey } from "./redact-provider-key.mjs";

const UNBILLED_ERROR_TYPES = new Map([
  [400, "invalid_request_error"], [401, "authentication_error"], [403, "permission_error"], [404, "not_found_error"],
  [413, "request_too_large"], [429, "rate_limit_error"], [529, "overloaded_error"]
]);

function extractText(payload) {
  return (payload.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export class AnthropicProvider {
  constructor({ apiKey, model, timeoutMs = 180000, maxOutputTokens = 12000, cacheSystemPrompt = false, requestBudget } = {}) {
    this.id = "anthropic";
    this.apiKey = apiKey;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.maxOutputTokens = maxOutputTokens;
    this.cacheSystemPrompt = cacheSystemPrompt;
    this.requestBudget = requestBudget;
    this.privateInferenceIsolation = Object.freeze({ packetOnly: true, freshContextPerGenerate: true, tools: false, filesystem: false, sessionPersistence: false, transport: "anthropic-messages-api" });
  }

  async generate({ system, user, metadata = {} }) {
    const body = JSON.stringify({
      model: this.model,
      max_tokens: this.maxOutputTokens,
      system: this.cacheSystemPrompt ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system,
      messages: [{ role: "user", content: user }]
    });
    if (this.requestBudget) {
      return this.requestBudget(this.model, body, this.maxOutputTokens, (recordReceipt) => this.#generate(body, metadata, recordReceipt));
    }
    return this.#generate(body, metadata);
  }

  async #generate(body, metadata, recordReceipt) {
    const apiKey = this.apiKey;
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body,
      ...(recordReceipt ? { redirect: "error" } : {}),
      signal: AbortSignal.timeout(this.timeoutMs)
    }).catch((cause) => {
      throw new ProviderError(`Anthropic request failed during ${metadata.stage ?? "generation"}.`, { cause });
    });

    const requestId = response.headers.get("request-id") ?? undefined;
    const payload = await response.json().catch(() => ({}));
    if (recordReceipt) {
      const expectedErrorType = UNBILLED_ERROR_TYPES.get(response.status);
      if (payload?.usage != null) recordReceipt(redactProviderKey({ usage: payload.usage }, apiKey));
      else if (expectedErrorType && payload?.type === "error" && payload.error?.type === expectedErrorType) {
        recordReceipt(redactProviderKey({ unbilled: true }, apiKey));
      }
    }
    if (!response.ok) {
      throw new ProviderError(`Anthropic returned HTTP ${response.status}.`, {
        details: redactProviderKey({ requestId, status: response.status, error: payload?.error ?? payload }, apiKey)
      });
    }
    if (payload.stop_reason === "refusal") {
      throw new ProviderError("Anthropic refused the request.", {
        details: redactProviderKey({ requestId, responseId: payload.id, stopReason: payload.stop_reason }, apiKey)
      });
    }
    const text = extractText(payload);
    if (!text) {
      throw new ProviderError("Anthropic returned no text.", { details: redactProviderKey({ requestId, responseId: payload.id }, apiKey) });
    }
    return redactProviderKey({
      provider: this.id,
      model: this.model,
      text,
      requestId,
      responseId: payload.id,
      usage: payload.usage
    }, apiKey);
  }
}
