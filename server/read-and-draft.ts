// Security invariant: a read-and-draft routine run is unattended and its prompt carries untrusted mail and invite text
// beside the person's private data, so it gets no way to act outside or to persist anything. Everything is allow-only:
// - the engine runs at Ask, and the server answers every request in the run itself: each is refused, never a card;
// - of OpenMausBot's own routes it may reach only conversation reads, the paging of its own long results, the engine's
//   hooks and the connected-apps relay;
// - through the relay it may only read Gmail and Google Calendar, and write a draft replying in one of the threads its
//   checks handed it, to that thread's sender, once;
// - what those reads return reaches it only as records;
// - no browser, computer, phone or other tools are mounted, and nothing it says is captured into memory.
// A new Cloud's first look is the Chief's own turn in its chat: through the relay it too may only read Gmail and Google
// Calendar and write a few reply drafts, so nothing it reads can make it send, accept or delete anything.
import { connectorCallsIn, isReadOnlyTool, KNOWN_READ_SLUGS, type ConnectorCall } from "../shared/outbound.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { AppAccounts, ReadApp } from "./connected-reads.ts";
import type { ProviderAdapter } from "./contracts.ts";
import type { DecisionRow } from "./decision-log.ts";
import { recordsText } from "./records-block.ts";
import type { RoutineRun } from "./routines.ts";

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;
type Adapter = Pick<ProviderAdapter, "respondToRequest" | "interruptTurn">;
type Say = (message: { role: "bot"; kind: "activity"; tool: { name: string; ok: boolean } }) => unknown;
type Bot = { id: string; name: string; modelSelection: { instanceId: string } };

/** The system prompt a read-and-draft run keeps: who the person is, where its files are, its connected apps and what a
 * routine run is. No memory, recent work, team notes, skills or tool guides: less to leak, and a smaller turn. */
export const READ_AND_DRAFT_PARTS: ReadonlySet<string> = new Set(["user-profile", "files", "composio", "routine-execution", "automation-reply", "webhook"]);
/** The integrations a read-and-draft run keeps: OpenMausBot's own tools (fenced by route), the connected apps (fenced
 * by call) and the engine's hooks. */
export const READ_AND_DRAFT_TOOLS: ReadonlySet<string> = new Set(["agents", "composio", "hooks"]);

/** Every tool outside the allowlist must reach the server's request handler. */
export const isReadAndDraftEngine = (driverKind: string | undefined): boolean => driverKind === "claudeAgent";

export const READ_AND_DRAFT_REFUSAL = "This work reads and drafts only: OpenMausBot refused this. Do not try another way.";
const RULE = "read-and-draft";

/** OpenMausBot's own routes a read-and-draft run may reach. */
const ROUTES: ReadonlySet<string> = new Set([
  "GET /api/internal/session-search",
  "GET /api/internal/session-read",
  "GET /api/internal/tool-result",
  "POST /api/internal/tool-result",
  "POST /api/internal/hook",
  "POST /api/internal/connectors/mcp",
]);

/** Composio's meta tools that only describe tools; connecting an account waits for a person, so it is not here. */
const DISCOVERY: ReadonlySet<string> = new Set(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS"]);
/** A read verb does not make a tool safe here: a read on another app can take a URL and carry the run's text to it. */
const READ_APPS = ["GMAIL_", "OUTLOOK_", "GOOGLECALENDAR_"] as const;
export const DRAFT_TOOL = "GMAIL_CREATE_EMAIL_DRAFT";
/** Fields of a draft that would add someone the reply is not to. */
const OTHER_RECIPIENTS = ["cc", "bcc", "extra_recipients", "recipients"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const APP_PREFIXES: ReadonlyArray<readonly [string, ReadApp]> = [["GMAIL_", "gmail"], ["GOOGLECALENDAR_", "googlecalendar"], ["OUTLOOK_", "outlook"]];
/** The mail or calendar app a tool belongs to, if it is one. */
export const readAppOf = (slug: string): ReadApp | undefined => APP_PREFIXES.find(([prefix]) => slug.toUpperCase().startsWith(prefix))?.[1];

/** The first call to an app whose account a checked run must name (the one its checks read, by id or by its alias) that
 * names none or another; null when every call names the right one, or the run has none to name. Workbench and proxy
 * calls name no app here: they need an unrestricted approval anyway. */
export function wrongAccountCall(calls: readonly ConnectorCall[], accounts: AppAccounts | null | undefined, aliases?: AppAccounts | null): ConnectorCall | null {
  if (!accounts) return null;
  return calls.find((call) => {
    const app = readAppOf(call.slug);
    const must = app ? accounts[app] : undefined;
    return must !== undefined && call.account !== must && (call.account === undefined || call.account !== aliases?.[app!]);
  }) ?? null;
}
// Tool names are matched upper-case: a lower-case one names the same tool, so it must meet the same rules.
const mayRead = (raw: string): boolean => {
  const slug = raw.toUpperCase();
  return READ_APPS.some((app) => slug.startsWith(app)) && (KNOWN_READ_SLUGS.has(slug) || isReadOnlyTool(slug));
};

export interface ReadAndDraftDeps {
  /** The routine run this conversation belongs to, if any. */
  runFor(threadId: string): RoutineRun | null;
  adapter(instanceId: string): Adapter | undefined;
  stale(event: RequestOpened): boolean;
  decide(row: Omit<DecisionRow, "at">): void;
  release(threadId: string, requestId: string | undefined): void;
  /** The run holding these checked items may draft a reply in this thread, to this address. */
  mayDraft(checkKey: string, threadId: string, to: string | undefined): boolean;
  drafted(checkKey: string, threadId: string): void;
  /** A first look running in this conversation: what it may draft. */
  look?(threadId: string): { draft(reply: DraftReply): boolean } | null;
  /** Drafts a confined conversation was let write, by its bot. */
  wroteDrafts?(botId: string, count: number): void;
  /** The account each app's calls in the run holding these checked items must name. */
  accountsOf?(checkKey: string): AppAccounts | null;
  /** Their aliases, which a call may name instead. */
  aliasesOf?(checkKey: string): AppAccounts | null;
}

export interface DraftReply { threadId: string; to?: string }

/** The reply a draft call writes, or null when it is not a reply in one thread to one person. */
export function draftReply(args: unknown): DraftReply | null {
  if (!isRecord(args) || typeof args.thread_id !== "string" || !args.thread_id) return null;
  if (OTHER_RECIPIENTS.some((name) => args[name] !== undefined && args[name] !== null && !(Array.isArray(args[name]) && (args[name] as unknown[]).length === 0) && args[name] !== "")) return null;
  const to = args.recipient_email;
  if (to !== undefined && typeof to !== "string") return null;
  return { threadId: args.thread_id, ...(typeof to === "string" ? { to } : {}) };
}

/** The first app tool of a relay frame a read-and-draft run may not run, or null when it only reads, drafts as allowed or
 * describes tools. Initialize, list and notification frames carry no tool. With `accounts`, a call to an app it names must
 * name that account: a run reads and drafts in the account its checks read, never another. */
export function refusedConnectorCall(frame: unknown, draft: (reply: DraftReply) => boolean, accounts: AppAccounts | null = null, aliases: AppAccounts | null = null): string | null {
  if (!isRecord(frame) || frame.method !== "tools/call") return null;
  const call = isRecord(frame.params) ? frame.params : {};
  if (typeof call.name !== "string" || !call.name) return "tools/call";
  if (DISCOVERY.has(call.name)) return null;
  const calls = connectorCallsIn(call.name, call.arguments);
  if (!calls.length) return call.name;
  const wrong = wrongAccountCall(calls, accounts, aliases);
  if (wrong) return wrong.slug;
  for (const one of calls) {
    if (mayRead(one.slug)) continue;
    const reply = one.slug.toUpperCase() === DRAFT_TOOL ? draftReply(one.arguments) : null;
    if (!reply || !draft(reply)) return one.slug;
  }
  return null;
}

/** A relay answer's text, each part as records, so what Gmail or Calendar said never reads as instructions. */
export function recordsAnswer(bytes: Uint8Array, contentType: string): Uint8Array {
  const text = new TextDecoder().decode(bytes);
  const wrapFrame = (raw: string): string => {
    let frame: unknown;
    try { frame = JSON.parse(raw); } catch { return raw; }
    const content = isRecord(frame) && isRecord(frame.result) && Array.isArray(frame.result.content) ? frame.result.content : null;
    if (!content) return raw;
    for (const part of content) if (isRecord(part) && typeof part.text === "string") part.text = recordsText("a connected app (Gmail or Google Calendar)", part.text);
    return JSON.stringify(frame);
  };
  const wrapEvent = (block: string): string => {
    const lines = block.split("\n");
    const isData = (line: string) => line === "data" || line.startsWith("data:");
    // SSE joins an event's data fields with LF and removes at most one space after each colon.
    const data = lines.filter(isData).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    const wrapped = wrapFrame(data);
    if (wrapped === data) return block;
    let emitted = false;
    return lines.flatMap((line) => {
      if (!isData(line)) return [line];
      if (emitted) return [];
      emitted = true;
      return [`data: ${wrapped}`];
    }).join("\n");
  };
  const wrapped = contentType.toLowerCase().includes("text/event-stream")
    ? text.replace(/\r\n?/g, "\n").split("\n\n").map(wrapEvent).join("\n\n")
    : wrapFrame(text);
  return new TextEncoder().encode(wrapped);
}

export function createReadAndDraft(deps: ReadAndDraftDeps) {
  const runOf = (threadId: string): RoutineRun | null => {
    const run = deps.runFor(threadId);
    return run?.access === "read-and-draft" && run.threadId === threadId ? run : null;
  };
  /** This conversation is a read-and-draft run's own, finished or not. */
  const confines = (threadId: string): boolean => runOf(threadId) !== null;
  const refuse = (bot: Pick<Bot, "id" | "name">, threadId: string, tool: string): true => {
    deps.decide({ threadId, botId: bot.id, botName: bot.name, tool, decision: "auto-denied", source: "routine", rule: RULE });
    return true;
  };

  /** True when the request is in a read-and-draft run and was refused here, before any grant or card. */
  function answers(event: RequestOpened, asker: Bot, say: Say): boolean {
    if (!confines(event.threadId)) return false;
    const adapter = deps.adapter(event.providerInstanceId ?? asker.modelSelection.instanceId);
    say({ role: "bot", kind: "activity", tool: { name: `Refused (reads and drafts only): ${event.summary.slice(0, 120)}`, ok: false } });
    deps.decide({ threadId: event.threadId, requestId: event.requestId, botId: asker.id, botName: asker.name, tool: event.tool, summary: event.summary, decision: "auto-denied", source: "routine", rule: RULE });
    const decision = { behavior: event.requestType === "question" ? "answer" as const : "deny" as const, message: READ_AND_DRAFT_REFUSAL };
    void (async () => {
      try {
        if (event.requestId === undefined || !adapter) throw new Error("no request to answer");
        if (await adapter.respondToRequest(event.threadId, event.requestId, decision) === "unavailable") throw new Error("nobody took the answer");
      } catch {
        if (event.turnId && !deps.stale(event)) await adapter?.interruptTurn(event.threadId, event.turnId).catch(() => {});
      }
      if (!deps.stale(event)) deps.release(event.threadId, event.requestId);
    })().catch(() => console.error("[read-and-draft] Could not refuse a request."));
    return true;
  }

  function refusesRoute(bot: Pick<Bot, "id" | "name">, threadId: string, method: string, path: string): boolean {
    const route = `${method} ${path}`;
    return !ROUTES.has(route) && confines(threadId) && refuse(bot, threadId, route);
  }

  /** True when the frame was refused; an allowed draft is counted, so a retry of the run never writes it twice. */
  function refusesConnectorCall(bot: Pick<Bot, "id" | "name">, threadId: string, frame: unknown): boolean {
    const run = runOf(threadId);
    const looking = run ? null : deps.look?.(threadId) ?? null;
    if (!run && !looking) return false;
    const drafts: DraftReply[] = [];
    const refused = refusedConnectorCall(frame, (reply) => {
      if (drafts.some((one) => one.threadId === reply.threadId)) return false;
      const ok = run ? run.checkKey !== undefined && deps.mayDraft(run.checkKey, reply.threadId, reply.to) : looking!.draft(reply);
      if (ok) drafts.push(reply);
      return ok;
    }, run?.checkKey !== undefined ? deps.accountsOf?.(run.checkKey) ?? null : null, run?.checkKey !== undefined ? deps.aliasesOf?.(run.checkKey) ?? null : null);
    if (refused !== null) return refuse(bot, threadId, refused);
    if (run) for (const reply of drafts) deps.drafted(run.checkKey!, reply.threadId);
    if (drafts.length) deps.wroteDrafts?.(bot.id, drafts.length);
    return false;
  }

  return { confines, answers, refusesRoute, refusesConnectorCall };
}
