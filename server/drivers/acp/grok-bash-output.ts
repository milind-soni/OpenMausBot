import { redactSecretsInText } from "../../redact.ts";

type Fields = Record<string, unknown>;
const RESULT_FIELDS = ["rawOutput", "content"];
const STREAM_FIELDS = ["stdout", "stderr", "output", "content", "error", "text"];
const utf8 = new TextDecoder("utf-8", { fatal: true });

function isByteArray(values: unknown[]): values is number[] {
  for (const byte of values) {
    if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) return false;
  }
  return true;
}

function hasBinaryControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || code === 27) continue;
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function decodeBytes(bytes: number[]): string {
  let text: string;
  try { text = utf8.decode(new Uint8Array(bytes)); }
  catch { return "[binary content omitted]"; }
  return hasBinaryControl(text) ? "[binary content omitted]" : redactSecretsInText(text);
}

function isRecord(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function decodeGrokBashOutput(update: Fields): Fields {
  let remaining = 256_000;
  function decodeArray(values: unknown[], field: string, depth: number): unknown {
    if (!values.length) return field === "stdout" || field === "stderr" ? "" : values;
    if (isRecord(values[0])) {
      let result = values;
      for (let i = 0; i < values.length; i++) {
        const part = values[i];
        if (!isRecord(part)) continue;
        const decoded = decodeFields(part, depth + 1);
        if (decoded === part) continue;
        if (result === values) result = values.slice();
        result[i] = decoded;
      }
      return result;
    }
    if (field === "error" || !isByteArray(values)) return values;
    if (values.length > remaining) return "[large content omitted]";
    remaining -= values.length;
    return decodeBytes(values);
  }

  function decodeFields(source: Fields, depth: number): Fields {
    if (depth > 12) return source;
    let result = source;
    for (const field of depth === 0 ? RESULT_FIELDS : STREAM_FIELDS) {
      if (field === "text" && source.type !== "text") continue;
      const value = source[field];
      const decoded = Array.isArray(value) ? decodeArray(value, field, depth)
        : isRecord(value) ? decodeFields(value, depth + 1) : value;
      if (decoded === value) continue;
      if (result === source) result = { ...source };
      result[field] = decoded;
    }
    return result;
  }

  return decodeFields(update, 0);
}
