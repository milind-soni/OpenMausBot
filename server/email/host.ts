// What server/index.ts needs from the Email connector, in one object so the host file gains next to nothing: the per-turn
// mount, the prompt part, the internal MCP handler (per-bot verdict, decision rows, what a read marks) and the Cloud health
// merge. The tools run here, in the server: the box gets a turn's capability, never the password or a way to a mail server.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { EMAIL_MCP_SERVER, EMAIL_READ_TOOL_NAMES, EMAIL_SLUG, type EmailToolName } from "../../shared/email.ts";
import { connectorAccessDecision, describeConnectorScopes, type ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { ConnectorToolGrant } from "../../shared/wire.ts";
import { connectorRefusalText, connectorScopeRefusalText, evaluateConnectorTools } from "../connector-verdict.ts";
import { appendDecision } from "../decision-log.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { boxUploadsDir } from "../bot-box/plan.ts";
import { harnessMcpTokenEnv } from "../harness-mcp-token.ts";
import { AGENTS_NODE_FLAG, SPAWNED_PROXIES } from "../proxy-paths.ts";
import { EmailError, LASTING_SENDING_FAULTS, LIST_MAX, listMailboxes, MAX_FILE_ATTACHMENT_BYTES, listMessages, moveMessages, readMessage, saveDraft, searchMessages, sendMessage, SendingError, type FileAttachment } from "./client.ts";
import { EMAIL_CANT_SEND_PROMPT, EMAIL_CANT_SEND_TEXT, EMAIL_INSTRUCTIONS, EMAIL_NOT_CONNECTED_TEXT, EMAIL_NOT_SENT_TEXT, EMAIL_PROMPT, EMAIL_TO_CONNECT_PROMPT } from "./instructions.ts";
import { sendingProblem, type EmailService } from "./service.ts";
import type { EmailAccount } from "./store.ts";
import { EMAIL_TOOLS, emailError, emailText, emailToolCallProblem, isEmailRead, isEmailToolName, type EmailTool, type EmailToolResult } from "./tools.ts";
import { serverTurnedOff } from "../drivers/agents-tool-groups.ts";

export const EMAIL_INTERNAL_MCP_PATH = "/api/internal/email/mcp";

export interface EmailBot {
  id: string;
  name: string;
  color?: string;
  composio?: boolean;
  connectorTools?: Record<string, ConnectorToolGrant>;
  connectorScopes?: ConnectorScopes;
  toolsOff?: readonly string[];
}

export interface EmailHostDeps {
  service: EmailService;
  dataDir: string;
  bot(id: string): EmailBot | undefined | null;
  inRoom(threadId: string): boolean;
  appendMessage(threadId: string, message: Record<string, unknown>): void;
  /** Mail is outside text: the conversation that read some is outside work from then on (server/host/outside-lineage.ts). */
  markOutside(threadId: string): void;
  /** An organisation's policy can keep this app off. */
  appAllowed?(): boolean;
  /** Calls back on what the store changes. */
  onChange?(listener: (change: { type: string; threadId?: string; botId?: string }) => void): unknown;
  /** Test seams. */
  run?: Partial<{ listMailboxes: typeof listMailboxes; listMessages: typeof listMessages; searchMessages: typeof searchMessages; readMessage: typeof readMessage; sendMessage: typeof sendMessage; saveDraft: typeof saveDraft; moveMessages: typeof moveMessages }>;
}

/** Reads one of the calling bot's own files for an attachment, by attach_file's rule (server/bot-attachment.ts readBotFile). */
export type EmailFileReader = (path: string) => Promise<{ name: string; mime: string; content: Buffer }>;

/** Whether this bot gets the Email tools at all: off with connected apps off, or with a scope or grant record that leaves it out. */
export function emailAllowedFor(bot: Pick<EmailBot, "composio" | "connectorScopes" | "connectorTools">): boolean {
  if (bot.composio === false) return false;
  if (bot.connectorScopes && !Object.hasOwn(bot.connectorScopes.apps, EMAIL_SLUG)) return false;
  if (bot.connectorTools !== undefined && !Object.hasOwn(bot.connectorTools, EMAIL_SLUG)) return false;
  return true;
}

const action = (name: string) => { const words = name.replace(/^EMAIL_/u, "").replace(/_+/gu, " ").toLowerCase(); return words ? words[0]!.toUpperCase() + words.slice(1) : name; };

type Verdict = { ok: true; rule: string } | { ok: false; text: string; rule: string };

export function emailAccess(bot: EmailBot, name: string): Verdict {
  if (!emailAllowedFor(bot)) return { ok: false, rule: `scope:${EMAIL_SLUG}:app`, text: connectorScopeRefusalText({ kind: "tools", invoked: name, names: [name] }, "app", bot.name, "Email", action(name)) };
  const verdict = evaluateConnectorTools([name], bot.connectorTools, [EMAIL_SLUG]);
  if (!verdict.allowed) return { ok: false, rule: `connectorTools.${EMAIL_SLUG}`, text: connectorRefusalText(verdict.denials) };
  const access = connectorAccessDecision(bot.connectorScopes, [{ slug: name }], [EMAIL_SLUG]);
  if (!access.ok) return { ok: false, rule: `scope:${EMAIL_SLUG}:${access.reason}`, text: connectorScopeRefusalText({ kind: "tools", invoked: name, names: [name] }, access.reason, bot.name, "Email", action(name)) };
  return { ok: true, rule: verdict.legacy ? `scope:${EMAIL_SLUG}` : verdict.rule };
}

export function createEmailHost(deps: EmailHostDeps) {
  const { service } = deps;
  // A message's saved attachments go with the conversation, or the bot, that asked for them.
  deps.onChange?.((change) => {
    const root = join(deps.dataDir, "box-uploads");
    const gone = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch (error) { console.warn("Email: a saved attachment could not be removed:", error); } };
    const id = (value: string | undefined): value is string => typeof value === "string" && /^[\w-]{1,128}$/u.test(value);
    if (change.type === "bot.deleted" && id(change.botId)) gone(join(root, change.botId));
    if (change.type === "thread.deleted" && id(change.threadId)) {
      let bots: string[] = [];
      try { bots = readdirSync(root); } catch {}
      for (const bot of bots) gone(join(root, bot, change.threadId));
    }
  });
  const run = { listMailboxes, listMessages, readMessage, searchMessages, sendMessage, saveDraft, moveMessages, ...deps.run };
  const allowedHere = () => deps.appAllowed?.() ?? true;
  const shown = (bot: EmailBot) => emailAllowedFor(bot) && !serverTurnedOff(bot.toolsOff, "email");
  const mounts = (bot: EmailBot) => allowedHere() && service.mounted() && shown(bot);

  function account(address: unknown): EmailAccount | EmailToolResult {
    const accounts = service.store.list();
    if (!accounts.length) return emailError(EMAIL_NOT_CONNECTED_TEXT);
    if (typeof address === "string" && address) return service.store.get(address) ?? emailError(`No mailbox ${address} is connected. Connected: ${accounts.map((one) => one.address).join(", ")}.`);
    if (accounts.length > 1) return emailError(`Say which mailbox with account: ${accounts.map((one) => one.address).join(", ")}.`);
    return accounts[0]!;
  }

  async function files(paths: unknown, openFile: EmailFileReader | undefined): Promise<{ files?: FileAttachment[] }> {
    if (!Array.isArray(paths) || !paths.length) return {};
    if (!openFile) throw new EmailError("refused", "Files can't be attached from here.");
    const files: FileAttachment[] = [];
    let total = 0;
    for (const path of paths as string[]) {
      let file: Awaited<ReturnType<EmailFileReader>>;
      try { file = await openFile(path); }
      catch (error) { throw new EmailError("not-found", `${path} could not be attached: ${(error as Error).message}. Attach only files from your working folder or this chat, as with attach_file.`); }
      // Stops reading at the cap rather than holding every file first.
      total += file.content.length;
      if (total > MAX_FILE_ATTACHMENT_BYTES) throw new EmailError("too-big", `The files come to more than ${MAX_FILE_ATTACHMENT_BYTES / 1024 ** 2} MB together, so nothing was attached.`);
      files.push({ filename: file.name, contentType: file.mime, content: file.content });
    }
    return { files };
  }

  type CallOutcome = { result: EmailToolResult; move?: { to: string; moved: number[] } };

  async function call(name: EmailToolName, args: Record<string, any>, mailbox: EmailAccount, capability: { botId: string; threadId: string }, assertActive: () => void, openFile?: EmailFileReader): Promise<CallOutcome> {
    const { guard } = service;
    const box = typeof args.mailbox === "string" && args.mailbox ? args.mailbox : "INBOX";
    const limit = Math.min(args.limit ?? 20, LIST_MAX);
    const from = mailbox.address;
    const done = (result: EmailToolResult): CallOutcome => ({ result });
    switch (name) {
      case "EMAIL_LIST_MAILBOXES": return done(emailText({ account: from, mailboxes: await run.listMailboxes(mailbox, guard) }));
      case "EMAIL_LIST_MESSAGES": return done(emailText({ account: from, mailbox: box, ...await run.listMessages(mailbox, guard, { mailbox: box, limit, ...(args.before_uid ? { beforeUid: args.before_uid } : {}) }) }));
      case "EMAIL_SEARCH_MESSAGES": return done(emailText({ account: from, mailbox: box, ...await run.searchMessages(mailbox, guard, { mailbox: box, limit, ...pick(args, ["text", "from", "to", "subject", "since", "before", "unread"]) }) }));
      case "EMAIL_READ_MESSAGE": return done(emailText({ account: from, mailbox: box, ...await run.readMessage(mailbox, guard, { mailbox: box, uid: args.uid, ...(args.save_attachments === true ? { saveTo: boxUploadsDir(deps.dataDir, capability.botId, capability.threadId) } : {}) }) }));
      case "EMAIL_SEND_MESSAGE": {
        let threading = {};
        if (args.reply_to_uid) {
          const original = await run.readMessage(mailbox, guard, { mailbox: box, uid: args.reply_to_uid });
          // RFC 5322 section 3.6.4: keep the parent's ancestors, then append its own ID.
          const ancestors = original.references ?? (original.inReplyTo && /^<[^<>\s]+>$/u.test(original.inReplyTo) ? [original.inReplyTo] : []);
          const references = [...ancestors, ...(original.messageId ? [original.messageId] : [])];
          threading = { ...(original.messageId ? { inReplyTo: original.messageId } : {}), ...(references.length ? { references: references.join(" ") } : {}) };
        }
        return done(emailText({ account: from, ...await run.sendMessage(mailbox, guard, { to: args.to, subject: args.subject, text: args.text, ...pick(args, ["cc", "bcc", "html", "inline_images"]), ...await files(args.attachments, openFile), ...threading }, assertActive) }));
      }
      case "EMAIL_SAVE_DRAFT":
        return done(emailText({ account: from, ...await run.saveDraft(mailbox, guard, { subject: args.subject, text: args.text, ...pick(args, ["to", "cc", "bcc", "html", "inline_images", "mailbox"]), ...await files(args.attachments, openFile), ...(args.replace_uid ? { replaceUid: args.replace_uid } : {}) }) }));
      case "EMAIL_MOVE_MESSAGES": {
        const move = await run.moveMessages(mailbox, guard, { mailbox: box, uids: args.uids, ...pick(args, ["to", "role"]) }, assertActive);
        return { result: emailText({ account: from, ...move }), move: { to: move.to, moved: move.moved } };
      }
    }
  }

  return {
    mounts,
    /** A mailbox is connected here, so a bot can be given the Email tools. */
    available: () => allowedHere() && service.mounted(),
    integration(bot: EmailBot, mint: () => string, harnessUrl: string): { command: string; args: string[]; env: Record<string, string> } | null {
      if (!mounts(bot)) return null;
      return { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, EMAIL_MCP_SERVER], env: { ...AGENTS_NODE_FLAG, [harnessMcpTokenEnv("email")]: mint(), OMB_HARNESS_URL: harnessUrl } };
    },
    prompt(bot: EmailBot): string {
      if (!allowedHere() || service.status().state === "unavailable" || !shown(bot)) return "";
      if (!service.mounted()) return EMAIL_TO_CONNECT_PROMPT;
      const scopes = bot.connectorScopes ? { apps: { [EMAIL_SLUG]: bot.connectorScopes.apps[EMAIL_SLUG]! } } : undefined;
      const grant = bot.connectorTools?.[EMAIL_SLUG];
      const granted = grant && grant.tools !== "*" ? ` Of the email tools, this bot was granted only: ${grant.tools.join(", ")}.` : "";
      const cantSend = service.store.list().flatMap((one) => { const problem = sendingProblem(one); return problem ? [EMAIL_CANT_SEND_PROMPT(one.address, problem)] : []; }).join("");
      return EMAIL_PROMPT(service.store.list().map((one) => one.address)) + cantSend + granted + describeConnectorScopes(scopes);
    },
    toolListing: () => (service.status().state === "unavailable" ? null : { email: EMAIL_TOOLS.map(({ name, description }) => ({ name, description })) }),

    /** The JSON-RPC entry the harness proxy reaches: tools/list (what this bot may run) and tools/call (validate, verdict, run). */
    /** `readOnly`: only the reading tools, and what any other answers (work from the person's other place, server/bot-link/far-side.ts). */
    /** `openFile`: reads the bot's own files for `attachments`; without it no file can be attached. */
    async handle(body: unknown, capability: { botId: string; threadId: string }, assertActive: () => void, readOnly?: string, openFile?: EmailFileReader): Promise<{ tools: EmailTool[]; instructions: string } | EmailToolResult> {
      const request = (body ?? {}) as { method?: unknown; params?: unknown };
      // Re-read the live bot on every call, so a permission change wins over a request authenticated under the old one.
      const verdict = (name: string): Verdict => {
        if (readOnly !== undefined && !(EMAIL_READ_TOOL_NAMES as readonly string[]).includes(name)) return { ok: false, text: readOnly, rule: "read-only" };
        const bot = deps.bot(capability.botId); return bot ? emailAccess(bot, name) : { ok: false, text: "This bot no longer exists.", rule: "bot" };
      };
      if (request.method === "tools/list") {
        assertActive();
        return { tools: EMAIL_TOOLS.filter((tool) => verdict(tool.name).ok), instructions: EMAIL_INSTRUCTIONS };
      }
      if (request.method !== "tools/call") throw Object.assign(new Error("unsupported email method"), { status: 400 });
      const params = (request.params && typeof request.params === "object" ? request.params : {}) as { name?: unknown; arguments?: unknown };
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const problem = emailToolCallProblem(params.name, args);
      if (problem || !isEmailToolName(params.name)) return emailError(problem ?? "Unknown Email tool.");
      const name = params.name;
      assertActive();
      const allowed = verdict(name);
      const bot = deps.bot(capability.botId);
      appendDecision(deps.dataDir, { threadId: capability.threadId, botId: capability.botId, ...(bot ? { botName: bot.name } : {}), tool: name, decision: allowed.ok ? "auto-approved" : "auto-denied", source: "connector-scope", rule: allowed.rule });
      if (!allowed.ok) return emailError(allowed.text);
      const mailbox = account(args.account);
      if ("content" in mailbox) return mailbox;
      const cantSend = name === "EMAIL_SEND_MESSAGE" ? sendingProblem(mailbox) : undefined;
      if (cantSend) return emailError(EMAIL_CANT_SEND_TEXT(mailbox.address, cantSend));
      // Before anything comes back: a failure halfway must not leave mail in a conversation not marked as outside work.
      if (isEmailRead(name)) deps.markOutside(capability.threadId);
      let outcome: CallOutcome;
      try {
        outcome = await call(name, args, mailbox, capability, assertActive, openFile);
      } catch (error) {
        if (error instanceof SendingError) {
          if (!LASTING_SENDING_FAULTS.has(error.fault)) return emailError(EMAIL_NOT_SENT_TEXT(error.message));
          service.store.markSendingProblem(mailbox, error.message);
          return emailError(EMAIL_CANT_SEND_TEXT(mailbox.address, error.message));
        }
        const failed = error instanceof EmailError ? error : new EmailError("server", "The mail server did not finish this call.");
        if (failed.code === "password") service.store.markProblem(mailbox.address, mailbox.password, "The mail server stopped accepting this password. Connect it again.");
        return emailError(failed.code === "password"
          ? `The mail server stopped accepting the password for ${mailbox.address}. Ask the person to connect it again with request_credential, credential_id email, then end this turn.`
          : failed.message);
      }
      // A move that ran is recorded even if the turn was cancelled before its answer came back.
      if (outcome.move?.moved.length) {
        deps.appendMessage(capability.threadId, {
          role: "bot", kind: "activity", tool: { name: `mcp__${EMAIL_MCP_SERVER}__${name}`, ok: true, summary: serverLine(conversationLanguage(capability.threadId), "server.email.moved", { address: mailbox.address, count: outcome.move.moved.length, mailbox: outcome.move.to }) },
          ...(bot && deps.inRoom(capability.threadId) ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}),
        });
      }
      assertActive();
      if (mailbox.problem && !outcome.result.isError) service.store.markProblem(mailbox.address, mailbox.password, undefined);
      if (name === "EMAIL_SEND_MESSAGE" && !outcome.result.isError) {
        deps.appendMessage(capability.threadId, {
          role: "bot", kind: "activity", tool: { name: `mcp__${EMAIL_MCP_SERVER}__${name}`, ok: true, summary: serverLine(conversationLanguage(capability.threadId), "server.email.sent", { address: mailbox.address, count: (args.to as string[]).length }) },
          ...(bot && deps.inRoom(capability.threadId) ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}),
        });
      }
      return outcome.result;
    },

    /** Merges {email:{connected}} into the Cloud health connectors report, only while a mailbox is saved. */
    health(base: Promise<Record<string, { connected: boolean; pending?: boolean }>> | null) {
      if (!service.mounted()) return base;
      const email = { connected: service.store.list().some((one) => !one.problem) };
      return (base ?? Promise.resolve({})).then((connectors) => ({ ...connectors, email }), () => ({ email }));
    },
  };
}

export type EmailHost = ReturnType<typeof createEmailHost>;

function pick<T extends Record<string, unknown>>(source: T, names: readonly string[]): Record<string, any> {
  return Object.fromEntries(names.filter((name) => source[name] !== undefined).map((name) => [name, source[name]]));
}
