import { ProviderError } from "../core/errors.mjs";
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

// An upstream error can echo request fields, including a string as it appeared in JSON.
function redactRequestFields(text, fields) {
  if (typeof text !== "string") return undefined;
  const spellings = fields.filter((field) => typeof field === "string" && field)
    .flatMap((field) => [field, JSON.stringify(field).slice(1, -1)])
    .sort((a, b) => b.length - a.length);
  for (const spelling of spellings) {
    text = text.replaceAll(spelling, "[redacted]");
  }
  return text;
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
        enable_web_search: "off",
        enable_web_scraping: false,
        enable_web_citations: false,
        enable_x_search: false
      }
    });
    const fields = [this.apiKey, user, system];
    if (this.requestBudget) {
      return this.requestBudget(this.model, body, this.maxOutputTokens, (recordReceipt) => this.#generate(body, fields, recordReceipt));
    }
    return this.#generate(body, fields);
  }

  async #generate(body, fields, recordReceipt) {
    const response = await fetch("https://api.venice.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs)
    }).catch(() => {
      throw new ProviderError("Venice request failed.");
    });

    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined;
    const payload = await response.json().catch(() => null);
    if (recordReceipt && response.status === 200) recordReceipt({ usage: payload?.usage, cost: payload?.cost });
    if (!response.ok) {
      const error = payload?.error;
      if (recordReceipt && UNBILLED_STATUSES.has(response.status) && typeof error === "string") recordReceipt({ unbilled: true });
      throw new ProviderError(`Venice returned HTTP ${response.status}.`, {
        ...(response.status === 402 ? { code: "VENICE_BALANCE_EXHAUSTED" } : {}),
        details: { requestId: redactRequestFields(requestId, fields), status: response.status, error: redactRequestFields(error, fields) }
      });
    }
    const choice = payload?.choices?.[0];
    if (choice?.finish_reason === "content_filter") {
      throw new ProviderError("Venice refused the request.", {
        details: { requestId: redactRequestFields(requestId, fields), responseId: redactRequestFields(payload.id, fields), stopReason: choice.finish_reason }
      });
    }
    const text = extractText(choice?.message?.content);
    if (!text) {
      throw new ProviderError("Venice returned no text.", {
        details: { requestId: redactRequestFields(requestId, fields), responseId: redactRequestFields(payload?.id, fields) }
      });
    }
    return { provider: this.id, model: this.model, text, requestId, responseId: payload.id, usage: payload.usage };
  }
}
