// Copilot's approval requests as ACP permission requests, and a person's choice as the answer Copilot expects.
import { resolve } from "node:path";
import type { PermissionHandlerInvocation, PermissionRequest, PermissionRequestResult } from "@microsoft/copilot-sdk";

/** Without feedback Copilot takes a refusal for Stop and gives the whole turn up. */
export const DECLINED = "The user declined this action.";

export interface PermissionCard {
  toolCall: {
    toolCallId?: string;
    title: string;
    kind: "execute" | "edit" | "read" | "fetch" | "other";
    status: "pending";
    rawInput: Record<string, unknown>;
    locations?: Array<{ path: string }>;
    /** Copilot's own reviewer is for it. */
    _meta?: { copilot: { reviewed: true } };
  };
  /** The request in words, for a card that must be a question. */
  text: string;
  /** What "Allow for this chat" tells Copilot; absent where Copilot asks every time. */
  forSession?: PermissionRequestResult;
}

export type PermissionChoice = "allow_once" | "allow_always" | "reject_once";

export interface PermissionContext {
  cwd: string;
  /** An MCP server's name in OpenMausBot, from the name Copilot was given for it. */
  mcpServerName(name: string): string;
}

type SessionApproval = Extract<PermissionRequestResult, { kind: "approve-for-session" }> extends { approval?: infer Approval } ? Approval : never;

const forSession = (approval: SessionApproval): PermissionRequestResult => ({ kind: "approve-for-session", approval });

const lines = (...parts: Array<string | undefined>) => parts.flatMap((part) => part?.trim() || []).join("\n");

function hostname(url: string): string | undefined {
  try { return new URL(url).hostname || undefined; } catch { return undefined; }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Why a call that leaves Copilot's sandbox needs a person of its own. */
function sandboxEscape(request: PermissionRequest): string | undefined {
  const asked = request as { requestSandboxBypass?: boolean; requestSandboxPermissive?: boolean; requestSandboxBypassReason?: string };
  if (asked.requestSandboxBypass !== true) return undefined;
  return [asked.requestSandboxPermissive === true ? "Lifts the sandbox's file and process limits." : "Runs outside the sandbox.", asked.requestSandboxBypassReason]
    .filter(Boolean).join(" ");
}

/** The command behind a shell request, which the never-run list must see even where the prompt leaves it out. */
const commandOf = (request: PermissionRequest) => request.kind === "shell" ? (request as { fullCommandText?: string }).fullCommandText : undefined;

type Described = Pick<PermissionCard, "text" | "forSession"> & Omit<PermissionCard["toolCall"], "toolCallId" | "status"> & { reason?: string };

function describe(invocation: PermissionHandlerInvocation, request: PermissionRequest, context: PermissionContext): Described {
  const prompt = invocation.promptRequest;
  const absolute = (path: string) => resolve(context.cwd, path);
  const files = (paths: string[]) => ({ locations: paths.map((path) => ({ path: absolute(path) })) });
  switch (prompt?.kind) {
    case "commands":
      return {
        kind: "execute", title: prompt.fullCommandText, text: prompt.fullCommandText, rawInput: { command: prompt.fullCommandText },
        reason: prompt.warning ?? prompt.intention,
        ...(prompt.canOfferSessionApproval && prompt.commandIdentifiers.length ? { forSession: forSession({ kind: "commands", commandIdentifiers: prompt.commandIdentifiers }) } : {}),
      };
    case "write": {
      const path = absolute(prompt.resolvedPath ?? prompt.fileName);
      return {
        kind: "edit", title: path, text: `Edit ${path}`, rawInput: { path }, ...files([path]), reason: prompt.intention,
        ...(prompt.canOfferSessionApproval ? { forSession: forSession({ kind: "write" }) } : {}),
      };
    }
    case "read": {
      const path = absolute(prompt.resolvedPath ?? prompt.path);
      return { kind: "read", title: path, text: `Read ${path}`, rawInput: { path }, ...files([path]), reason: prompt.intention, forSession: forSession({ kind: "read" }) };
    }
    case "path": {
      const paths = prompt.paths.map(absolute);
      const [readable, ...more] = prompt.readOnlyDirectories ?? [];
      const allowed: PermissionRequestResult = readable
        ? { kind: "approve-read-only-for-session", directories: [readable, ...more] }
        : { kind: "approve-for-session" };
      const reason = lines("Outside this workspace", ...paths);
      if (prompt.accessKind === "shell") {
        const command = prompt.fullCommandText ?? commandOf(request) ?? paths.join("\n");
        return { kind: "execute", title: command, text: command, rawInput: { command }, reason, forSession: allowed };
      }
      const writes = prompt.accessKind === "write";
      return {
        kind: writes ? "edit" : "read", title: paths.join(", "), text: `${writes ? "Edit" : "Read"} ${paths.join(", ")}`,
        rawInput: paths.length === 1 ? { path: paths[0] } : { paths }, ...files(paths), reason, forSession: allowed,
      };
    }
    case "mcp": {
      const title = `mcp__${context.mcpServerName(prompt.serverName)}__${prompt.toolName}`;
      return {
        kind: "other", title, text: `${prompt.serverDisplayName ?? context.mcpServerName(prompt.serverName)}: ${prompt.toolTitle || prompt.toolName}`,
        rawInput: record(prompt.args), forSession: forSession({ kind: "mcp", serverName: prompt.serverName, toolName: prompt.toolName }),
      };
    }
    case "url": {
      const domain = hostname(prompt.url);
      return {
        kind: "fetch", title: prompt.url, text: `Open ${prompt.url}`, rawInput: { url: prompt.url },
        reason: prompt.redirectedFrom ? `Redirected from ${prompt.redirectedFrom}` : prompt.intention,
        ...(domain ? { forSession: { kind: "approve-for-session", domain } } : {}),
      };
    }
    case "memory":
      return { kind: "other", title: `Remember: ${prompt.fact}`, text: `Remember: ${prompt.fact}`, rawInput: { fact: prompt.fact }, reason: prompt.reason, forSession: forSession({ kind: "memory" }) };
    case "custom-tool":
      return { kind: "other", title: prompt.toolName, text: prompt.toolName, rawInput: record(prompt.args), reason: prompt.toolDescription, forSession: forSession({ kind: "custom-tool", toolName: prompt.toolName }) };
    case "hook":
      return { kind: "other", title: `Copilot hook on ${prompt.toolName}`, text: `Copilot hook on ${prompt.toolName}`, rawInput: record(prompt.toolArgs), reason: prompt.hookMessage };
    case "workflow": {
      const title = `${prompt.operation === "run" ? "Run" : "Save"} Copilot workflow ${prompt.name}`;
      return { kind: "other", title, text: title, rawInput: { name: prompt.name }, reason: prompt.description };
    }
    case "extension-management": {
      const title = ["Copilot extension", prompt.operation, prompt.extensionName].filter(Boolean).join(" ");
      return { kind: "other", title, text: title, rawInput: {} };
    }
    case "extension-launch":
      return { kind: "other", title: `Start Copilot extension ${prompt.extensionName}`, text: `Start Copilot extension ${prompt.extensionName}`, rawInput: {}, reason: prompt.capabilities?.join(", ") };
    case "extension-env-access": {
      const title = `Share environment variables with Copilot extension ${prompt.extensionName}`;
      return { kind: "other", title, text: title, rawInput: {}, reason: prompt.environmentVariables.join(", ") };
    }
    default: {
      const command = commandOf(request);
      return command
        ? { kind: "execute", title: command, text: command, rawInput: { command } }
        : { kind: "other", title: "GitHub Copilot asks for permission", text: "GitHub Copilot asks for permission", rawInput: {} };
    }
  }
}

export function permissionCard(request: PermissionRequest, invocation: PermissionHandlerInvocation, context: PermissionContext): PermissionCard {
  const { text, reason: why, forSession: remember, rawInput, ...toolCall } = describe(invocation, request, context);
  const review = invocation.assistedApprovalAssessment;
  const escape = sandboxEscape(request);
  const reason = lines(escape, review?.status === "completed" ? review.rationale : undefined, why);
  return {
    toolCall: {
      ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
      ...toolCall,
      status: "pending",
      rawInput: { ...rawInput, ...(reason ? { justification: reason } : {}), ...(escape ? { dangerouslyDisableSandbox: true } : {}) },
      ...(reviewed(invocation) ? { _meta: { copilot: { reviewed: true as const } } } : {}),
    },
    text: lines(text, reason),
    ...(remember && !onlyAPerson(invocation) ? { forSession: remember } : {}),
  };
}

export function permissionOptions(card: PermissionCard): Array<{ optionId: PermissionChoice; kind: PermissionChoice; name: string }> {
  return [
    { optionId: "allow_once", kind: "allow_once", name: "Allow" },
    ...(card.forSession ? [{ optionId: "allow_always" as const, kind: "allow_always" as const, name: "Allow for this chat" }] : []),
    { optionId: "reject_once", kind: "reject_once", name: "Don't allow" },
  ];
}

export function permissionAnswer(card: PermissionCard, choice: unknown): PermissionRequestResult {
  switch (choice) {
    case "allow_once": return { kind: "approve-once" };
    case "allow_always": return card.forSession ?? { kind: "approve-once" };
    case "reject_once": return { kind: "reject", feedback: DECLINED };
    default: return { kind: "user-not-available" };
  }
}

const onlyAPerson = (invocation: PermissionHandlerInvocation) => invocation.requiresHumanApproval === true || invocation.hostAutoApprovalAllowed === false;

/** Whether Copilot's own reviewer is for it and Copilot takes the reviewer's yes. */
export const reviewed = (invocation: PermissionHandlerInvocation) => invocation.canAcceptAssistedApproval === true && invocation.requiresHumanApproval !== true;

/** Whether Copilot, or a company's rules, will take only a person's own yes, at every approval level. */
export const needsPerson = (invocation: PermissionHandlerInvocation) => onlyAPerson(invocation) && !reviewed(invocation);
