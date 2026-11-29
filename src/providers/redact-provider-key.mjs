export function redactProviderKey(value, apiKey) {
  if (!apiKey) return value;
  if (typeof value === "string") {
    if (!value.includes(apiKey)) return value;
    const redacted = value.replaceAll(apiKey, "[redacted]");
    // The marker or its neighbors can contain the key for unusually short keys.
    return redacted.includes(apiKey) ? (apiKey === "█" ? "■" : "█") : redacted;
  }
  if (Array.isArray(value)) return value.map((item) => redactProviderKey(item, apiKey));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [
    redactProviderKey(name, apiKey), redactProviderKey(item, apiKey)
  ]));
}
