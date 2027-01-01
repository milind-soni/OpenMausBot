import { effectiveToolName } from "../../shared/outbound.ts";
import { redactCredentialsInText, redactSecretsInPrefix, redactSecretsInText } from "../../shared/redact.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { partialProviderFailure, type PartialProviderFailure } from "../drivers/partial-provider-failure.ts";
import {
  GROUP_GOAL_CONTROL_CLOSE,
  GROUP_GOAL_CONTROL_OPEN,
  parseGroupGoalDecision,
  visibleCoordinatorText,
  type GroupGoalDecision,
} from "../group-goal-run.ts";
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
    else if (key === "commands" && Array.isArray(field) && "type" in value && value.type === "session.commands") {
      out[key] = field.map((command) => {
        if (!command || typeof command !== "object" || Array.isArray(command)) return scrub(command, botId, key);
        const scrubbed = scrub(command, botId, key) as Record<string, unknown>;
        const rawName = (command as { name?: unknown }).name;
        if (typeof rawName === "string") scrubbed.name = redactCredentialsInText(rawName, botId);
        return scrubbed;
      });
    }
    else out[key] = scrub(field, botId, key);
  }
  return out;
}

type OpenRequest = Extract<RuntimeEvent, { type: "request.opened" }>;
type NativeInput = Pick<OpenRequest, "tool" | "summary" | "command" | "commandLine" | "reads">;
type ToolItemEvent = Extract<RuntimeEvent, { type: "item.started" | "item.updated" }>;
type NativeToolIdentity = Pick<ToolItemEvent, "title" | "input">;
type AssistantTextEvent = Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }>;
type RedactableEvent = RuntimeEvent & {
  [nativePermissionSummary]?: string;
  [partialProviderFailure]?: PartialProviderFailure;
};

// ACP can name an MCP tool only in the summary. A symbol survives the adapter's instance stamp but
// never enters JSON or the string-keyed copy delivered to listeners.
const nativePermissionSummary = Symbol("nativePermissionSummary");

export function permissionSummary(tool: string, original: string, summary: string) {
  return original !== summary && effectiveToolName(tool, original) !== effectiveToolName(tool, summary)
    ? { summary, [nativePermissionSummary]: original }
    : { summary };
}

// Grants, the safety floor, tool classification and goal envelopes need exact bytes. Keep them off the event and its serialized copies.
const nativeInputs = new WeakMap<OpenRequest, NativeInput>();
const nativeToolIdentities = new WeakMap<ToolItemEvent, NativeToolIdentity>();
const nativeAssistantTexts = new WeakMap<AssistantTextEvent, string>();

export function requestForPolicy(event: OpenRequest): OpenRequest {
  const input = nativeInputs.get(event);
  return input ? { ...event, ...input } : event;
}

export function requestWithNativeCommand(event: OpenRequest): OpenRequest {
  const input = nativeInputs.get(event);
  return input ? { ...event, command: input.command, commandLine: input.commandLine } : event;
}

export function nativeToolIdentity(event: Pick<ToolItemEvent, "title" | "input">): NativeToolIdentity | undefined {
  return nativeToolIdentities.get(event as ToolItemEvent);
}

export function nativeAssistantText(event: AssistantTextEvent): string {
  return nativeAssistantTexts.get(event) ?? event.text;
}

export function safeGoalReply(nativeJoined: string, redactedJoined: string, botId?: string): string {
  const { decision } = parseGroupGoalDecision(nativeJoined);
  if (!decision) return redactedJoined;
  const safeDecision: GroupGoalDecision = decision.status === "continue"
    ? {
        status: "continue",
        next: redactCredentialsInText(decision.next, botId),
        instruction: redactSecretsInText(decision.instruction, botId),
        ...(decision.detail !== undefined ? { detail: redactSecretsInText(decision.detail, botId) } : {}),
      }
    : {
        status: decision.status,
        detail: redactSecretsInText(decision.detail, botId),
      };
  const visible = visibleCoordinatorText(redactedJoined);
  const envelope = `${GROUP_GOAL_CONTROL_OPEN}${JSON.stringify(safeDecision)}${GROUP_GOAL_CONTROL_CLOSE}`;
  return visible ? `${visible}\n${envelope}` : envelope;
}

export function redactRuntimeEvent(event: RedactableEvent, botId?: string): RuntimeEvent {
  const clean = scrub(event, botId ?? (event.type === "content.delta" ? event.botId : undefined)) as RedactableEvent;
  if (event.type === "request.opened" && clean.type === "request.opened") {
    const { tool, command, commandLine, reads } = event;
    const summary = event[nativePermissionSummary] ?? event.summary;
    nativeInputs.set(clean, { tool, summary, command, commandLine, reads });
  } else if (
    (event.type === "item.started" || event.type === "item.updated")
    && event.itemType === "tool"
    && clean.type === event.type
    && (clean.title !== event.title || clean.input !== event.input)
  ) {
    nativeToolIdentities.set(clean, { title: event.title, input: event.input });
  } else if (
    event.type === "item.completed"
    && event.itemType === "assistant_text"
    && clean.type === "item.completed"
    && clean.itemType === "assistant_text"
    && clean.text !== event.text
  ) {
    nativeAssistantTexts.set(clean, event.text);
  } else if (
    event.type === "turn.completed"
    && clean.type === "turn.completed"
    && event[partialProviderFailure] !== undefined
  ) {
    clean[partialProviderFailure] = event[partialProviderFailure];
  }
  return clean;
}
