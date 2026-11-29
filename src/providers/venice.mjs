import { ProviderError } from "../core/errors.mjs";
import { redactProviderKey } from "./redact-provider-key.mjs";
import { hasVenicePrice } from "./venice-prices.mjs";

const UNBILLED_STATUSES = new Set([400, 401, 402, 403, 415, 429]);

function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export class VeniceProvider {
  constructor({ apiKey, model, timeoutMs = 180000, maxOutputTokens = 12000, cacheSystemPrompt = false, requestBudget } = {}) {
    this.id = "venice";
    this.apiKey = apiKey;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.maxOutputTokens = maxOutputTokens;
    this.cacheSystemPrompt = cacheSystemPrompt;
    this.requestBudget = requestBudget;
    this.privateInferenceIsolation = Object.freeze({ packetOnly: true, freshContextPerGenerate: true, tools: false, filesystem: false, sessionPersistence: false, transport: "venice-chat-completions-api" });
  }

  async generate({ system, user }) {
    if (!hasVenicePrice(this.model)) throw new ProviderError("This model has no Venice supervisor review price.", { code: "NO_PRICE_FOR_MODEL" });
    const body = JSON.stringify({
      model: this.model,
      max_tokens: this.maxOutputTokens,
      messages: [
        { role: "system", content: this.cacheSystemPrompt ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system },
        { role: "user", content: user }
      ],
      stream: false,
      venice_parameters: {
        include_venice_system_prompt: false,
        // Venice swagger.yaml lines 1672–1684 list the strings auto, off, and on, with off as the default.
        enable_web_search: "off",
        enable_web_scraping: false,
        enable_web_citations: false,
        enable_x_search: false
      }
    });
    if (this.requestBudget) {
      return this.requestBudget(this.model, body, this.maxOutputTokens, (recordReceipt) => this.#generate(body, recordReceipt));
    }
    return this.#generate(body);
  }

  async #generate(body, recordReceipt) {
    const apiKey = this.apiKey;
    const response = await fetch("https://api.venice.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json"
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    }).catch(() => {
      throw new ProviderError("Venice request failed.");
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      if (recordReceipt && UNBILLED_STATUSES.has(response.status) && typeof payload?.error === "string") {
        recordReceipt(redactProviderKey({ unbilled: true }, apiKey));
      }
      throw new ProviderError(`Venice returned HTTP ${response.status}.`, {
        code: response.status === 402 ? "VENICE_BALANCE_EXHAUSTED" : "VENICE_HTTP_ERROR",
        details: { status: response.status }
      });
    }
    if (recordReceipt && response.status === 200) {
      recordReceipt(redactProviderKey({ usage: payload?.usage, cost: payload?.cost }, apiKey));
    }
    const choice = payload?.choices?.[0];
    if (choice?.finish_reason === "content_filter") {
      throw new ProviderError("Venice refused the request.");
    }
    const text = extractText(choice?.message?.content);
    if (!text) {
      throw new ProviderError("Venice returned no text.");
    }
    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined;
    return redactProviderKey({ provider: this.id, model: this.model, text, requestId, responseId: payload.id, usage: payload.usage }, apiKey);
  }
}
