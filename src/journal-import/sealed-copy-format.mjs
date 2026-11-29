export const SEALED_JOURNAL_COPY_KIND = "runner_journal_copy_sealed";
export const MAX_SEALED_BYTES = 1024 * 1024 * 1024;

const ENVELOPE_PREFIX_BYTES = 1024;
const JSON_STRING = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const JSON_NUMBER = String.raw`-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?`;
const JSON_SPACE = String.raw`[ \t\r\n]*`;
const ENVELOPE_FIELD = `${JSON_SPACE}(${JSON_STRING})${JSON_SPACE}:${JSON_SPACE}`
  + `(${JSON_STRING}|${JSON_NUMBER}|true|false|null)${JSON_SPACE}([,}])`;

// The export puts its kind near the start of a flat JSON envelope. Scan the opening
// fields without decoding the entire ciphertext or text upload.
export function hasSealedJournalCopyPrefix(bytes) {
  if (bytes.length > MAX_SEALED_BYTES) return false;
  const prefix = new TextDecoder().decode(bytes.subarray(0, ENVELOPE_PREFIX_BYTES));
  const start = /^[ \t\r\n]*\{/u.exec(prefix);
  if (!start) return false;
  const field = new RegExp(ENVELOPE_FIELD, "uy");
  field.lastIndex = start[0].length;
  for (let match; (match = field.exec(prefix));) {
    const [, key, value, end] = match;
    if (JSON.parse(key) === "kind") return JSON.parse(value) === SEALED_JOURNAL_COPY_KIND;
    if (end === "}") break;
  }
  return false;
}
