import { ValidationError } from "./errors.mjs";

function stripFence(trimmed) {
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function firstBalancedObject(text) {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (start === -1) start = i;
      depth += 1;
    } else if (char === "}" && start !== -1) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function parseModelJson(text, label = "model response", { privateOutput = false } = {}) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed && !privateOutput) {
    throw new ValidationError(`${label} was empty.`);
  }

  const stripped = stripFence(trimmed);
  const candidates = [stripped, firstBalancedObject(stripped)].filter(Boolean);
  let lastError;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      if (!privateOutput) lastError = error;
    }
  }

  if (privateOutput) {
    throw new ValidationError("Private model completion was not valid JSON.", {
      code: "PRIVATE_MODEL_INVALID_JSON",
      details: { length: typeof text === "string" ? text.length : 0 }
    });
  }
  throw new ValidationError(`${label} was not valid JSON.`, {
    cause: lastError,
    details: { preview: stripped.slice(0, 500) }
  });
}
