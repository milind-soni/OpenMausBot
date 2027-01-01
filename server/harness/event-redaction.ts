import { effectiveToolName } from "../../shared/outbound.ts";
import { redactCredentialsInText, redactSecretsInPrefix, redactSecretsInText } from "../../shared/redact.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { isSecretName, mask, redactSecrets } from "../redact.ts";

// Word masks must never change a routing id, discriminant, translation key or image bytes.
const LITERAL_FIELDS = new Set([
  "type", "itemType", "streamKind", "requestType", "activity", "kind", "status", "behavior", "source",
  "approvalScope", "origin", "nativeReview", "engineStart", "outcome", "limit", "trialCredit",
  "createdAt", "data",
]);

const CONTROL_FIELDS = new Set([
  "id", "key", "summaryCode", "provider", "tool", "stopReason", "handoffPath", "resource",
  "model", "selectedModel", "escalatedModel", "currentValue", "mcpFailed", "limitModels",
]);

function scrub(value: unknown, botId?: string, name = ""): unknown {
  if (typeof value === "string") {
    if (LITERAL_FIELDS.has(name)) return value;
    if (name === "delta") return redactSecretsInPrefix(value, botId);
    if (name.endsWith("Id") || CONTROL_FIELDS.has(name)) return redactCredentialsInText(value, botId);
    return isSecretName(name) ? mask(value) : redactSecretsInText(value, botId);
  }
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => scrub(item, botId, name));
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "raw" || key === "params" || key === "summaryParams") out[key] = redactSecrets(field, botId);
    else if (key === "reason" && field === "cap" && "type" in value && value.type === "cap.exhausted") out[key] = field;
    else out[key] = scrub(field, botId, key);
  }
  return out;
}

type OpenRequest = Extract<RuntimeEvent, { type: "request.opened" }>;
type NativeInput = Pick<OpenRequest, "tool" | "summary" | "command" | "commandLine" | "reads">;

// ACP can name an MCP tool only in the summary. A symbol survives the adapter's instance stamp but
// never enters JSON or the string-keyed copy delivered to listeners.
const nativePermissionSummary = Symbol("nativePermissionSummary");

export function permissionSummary(tool: string, original: string, summary: string) {
  return original !== summary && effectiveToolName(tool, original) !== effectiveToolName(tool, summary)
    ? { summary, [nativePermissionSummary]: original }
    : { summary };
}

// Grants, the safety floor and the repeat counter need exact bytes. Keep them off the event and its serialized copies.
const nativeInputs = new WeakMap<OpenRequest, NativeInput>();

export function requestForPolicy(event: OpenRequest): OpenRequest {
  const input = nativeInputs.get(event);
  return input ? { ...event, ...input } : event;
}

export function requestWithNativeCommand(event: OpenRequest): OpenRequest {
  const input = nativeInputs.get(event);
  return input ? { ...event, command: input.command, commandLine: input.commandLine } : event;
}

export function redactRuntimeEvent(event: RuntimeEvent & { [nativePermissionSummary]?: string }, botId?: string): RuntimeEvent {
  const clean = scrub(event, botId ?? (event.type === "content.delta" ? event.botId : undefined)) as RuntimeEvent;
  if (event.type === "request.opened" && clean.type === "request.opened") {
    const { tool, command, commandLine, reads } = event;
    const summary = event[nativePermissionSummary] ?? event.summary;
    nativeInputs.set(clean, { tool, summary, command, commandLine, reads });
  }
  return clean;
}
