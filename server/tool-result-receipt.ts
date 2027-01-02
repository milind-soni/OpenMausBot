import type { ToolResultReceipt } from "../packages/phone-protocol/src/wire-tool.ts";

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch {}
}

export function toolResult(output?: unknown, failedCall = false): ToolResultReceipt | undefined {
  try {
    const envelope = parsed(output);
    const failed = failedCall || record(envelope) && (envelope.isError || envelope.ok === false || envelope.error || envelope.failure_code ||
      ("exitCode" in envelope && envelope.exitCode !== 0));
    const content = Array.isArray(envelope) ? envelope : record(envelope) ? envelope.content : undefined;
    const result = record(envelope) && "exitCode" in envelope ? parsed(envelope.output)
      : record(envelope) && envelope.structuredContent != null ? envelope.structuredContent
      : Array.isArray(content) ? content.length === 1 && record(content[0]) && content[0].type === "text" ? parsed(content[0].text) : undefined : envelope;
    if (!record(result)) return failed ? "failed" : undefined;
    const statuses = [result.status, result.result].filter((value): value is string => typeof value === "string");
    if (statuses.some(status => ["sending", "unknown", "send-unknown", "delivery_unknown", "awaiting-result"].includes(status))) return "uncertain";
    if ([...statuses, result.failure_code].some(code => ["blocked", "needs_input", "missing_input", "missing_data", "permission_denied"].includes(String(code)))) return "blocked";
    if (statuses.some(status => status === "pending" || status === "accepted")) return "pending";
    if (failed || result.ok === false || result.failure_code || result.error ||
        statuses.some(status => status === "failed" || status === "source_unavailable")) return "failed";
    if (statuses.includes("partial")) return "partial";
    if (result.verified === false) return "failed";
    if (statuses.length && statuses.every(status => status === "verified" || result.verified === true && ["completed", "no_change"].includes(status))) {
      if (Array.isArray(content) && content.length > 1) return;
      const text = record(envelope) && record(envelope.structuredContent) && Array.isArray(content) && content.length === 1 && record(content[0]) && content[0].type === "text"
        ? parsed(content[0].text) : undefined;
      const verdict = record(text) ? toolResult(text) : undefined;
      return verdict && verdict !== "verified" ? verdict : "verified";
    }
  } catch { return; }
}
