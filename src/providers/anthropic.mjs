import { ProviderError } from "../core/errors.mjs";

const UNBILLED_STATUSES = new Set([400, 401, 403, 404, 413, 429, 529]);
const ANTHROPIC_ERROR_TYPES = new Set([
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error", "request_too_large",
  "rate_limit_error", "overloaded_error", "api_error", "billing_error", "timeout_error"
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
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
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
      if (payload?.usage != null) recordReceipt({ usage: payload.usage });
      else if (UNBILLED_STATUSES.has(response.status) && ANTHROPIC_ERROR_TYPES.has(payload?.error?.type)) {
        recordReceipt({ unbilled: true });
      }
    }
    if (!response.ok) {
      throw new ProviderError(`Anthropic returned HTTP ${response.status}.`, {
        details: { requestId, status: response.status, error: payload?.error ?? payload }
      });
    }
    if (payload.stop_reason === "refusal") {
      throw new ProviderError("Anthropic refused the request.", {
        details: { requestId, responseId: payload.id, stopReason: payload.stop_reason }
      });
    }
    const text = extractText(payload);
    if (!text) {
      throw new ProviderError("Anthropic returned no text.", { details: { requestId, responseId: payload.id } });
    }
    return {
      provider: this.id,
      model: this.model,
      text,
      requestId,
      responseId: payload.id,
      usage: payload.usage
    };
  }
}
