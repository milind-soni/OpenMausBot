// Which address an email goes from. With several email accounts the person says which, once per chat; until then a bot's
// new email is refused before it goes out and the chat asks. A bot naming an account is not the person's choice.
import type { EmailDraftFrom } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { widgetActions, type WidgetAction } from "../../shared/widget.ts";
import type { TurnKind } from "../agents-turn.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { draftIdsIn, draftShown, GMAIL_CREATE_DRAFT, GMAIL_SEND_DRAFT, GMAIL_UPDATE_DRAFT, isDraftTool } from "../email-draft-card.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Message, Store } from "../store.ts";
import { EMAIL_FROM, sendFromCard } from "./card.ts";
import { errorName } from "./state.ts";
import type { Note } from "./types.ts";

export interface MailAccount { app: string; accountId: string; name: string; alias?: string }
export type Services = Record<string, { accounts?: readonly { id: string; alias?: string; status: string }[] }>;

const NEW_EMAIL: Record<string, string> = { gmail: "GMAIL_SEND_EMAIL", outlook: "OUTLOOK_SEND_EMAIL" };
/** Every tool that sends a new email. A bot's own send of a draft is one: it would lead around the question. */
const SENDS: Record<string, string> = { GMAIL_SEND_EMAIL: "gmail", [GMAIL_SEND_DRAFT]: "gmail", OUTLOOK_SEND_EMAIL: "outlook", OUTLOOK_SEND_DRAFT: "outlook" };
const isSend = ({ slug }: ConnectorCall) => Object.hasOwn(SENDS, slug);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The person's words for a mailbox, next to which an account's name means the account and not just a word. */
const MAILBOX = "(?:e-?mails?|g-?mail|outlook|mail|mailbox|inbox|accounts?|address|adresse|postfach|konto|account|compte|cuenta|conta|correo|courriel|posta|konta|hesab\\p{L}*|почт\\p{L}*|аккаунт\\p{L}*)";
const NOT = /(?<!\p{L})(?:not|never|no|don['’]?t|do not|nicht|nie|kein\p{L}*|pas|jamais|nunca|jamás|não|non|mai|niet|nooit|geen|не|ні|değil|jangan|bukan|không|नहीं|मत)(?!\p{L})|[不别別勿]|ない|말고|아니|لا/iu;

function names(text: string, { name, alias }: MailAccount): boolean {
  if (name.includes("@") && new RegExp(`(?<![a-z0-9._%+-])${escaped(name)}(?!@|[a-z0-9-]|\\.[a-z0-9])`, "i").test(text)) return true;
  // An alias can be any word ("Work"), so "does this work?" must not count.
  return [name, alias].some((one) => {
    const word = one?.trim();
    if (!word) return false;
    const it = `(?<![\\p{L}\\p{N}])${escaped(word)}(?![\\p{L}\\p{N}])`;
    return text.trim().toLowerCase() === word.toLowerCase() || new RegExp(`${it}[\\s-]+${MAILBOX}(?!\\p{L})|(?<!\\p{L})${MAILBOX}[\\s:-]+${it}`, "iu").test(text);
  });
}

/** Whom an email goes to: naming that address says nothing about where it comes from. */
const goesTo = ({ arguments: args }: ConnectorCall): string =>
  JSON.stringify(Object.entries((args ?? {}) as Record<string, unknown>).filter(([key]) => /recipient|^to(?:_|$)|cc/i.test(key)).map(([, value]) => value)).toLowerCase();

/** The account the person's newest words name; null when those say not that one; undefined when none name just one. */
function named(words: readonly string[], accounts: readonly MailAccount[], to: string): MailAccount | null | undefined {
  for (const text of words.toReversed()) {
    const [one, another] = accounts.filter((account) => names(text, account));
    if (!one || another) continue;
    const said = text.toLowerCase(), address = one.name.toLowerCase();
    if (address.includes("@") && said.includes(address) && to.includes(address)) continue;
    // Without the address itself, whose own letters may read as a "no".
    return NOT.test(said.replaceAll(address, "")) ? null : one;
  }
  return undefined;
}

/** The account a call uses, by id, then by alias, or else the app's only one. */
function accountOf(accounts: readonly MailAccount[], app: string, account: string | undefined): MailAccount | undefined {
  const mine = accounts.filter((one) => one.app === app), said = account?.trim().toLowerCase();
  if (!said) return mine.length === 1 ? mine[0] : undefined;
  return mine.find((one) => one.accountId.toLowerCase() === said) ?? mine.find((one) => one.alias?.trim().toLowerCase() === said);
}

export type SendFrom = { ok: true; chosen?: MailAccount } | { ok: false; ask: MailAccount[] } | { ok: false; use: MailAccount };

/** Whether these calls may go out. `accounts`: those the bot may send with. `ownerWords`: the person's own, oldest first,
 *  since the choice was last looked at. */
export function sendFrom({ calls, accounts, chosen, ownerWords, unattended }: { calls: readonly ConnectorCall[]; accounts: MailAccount[]; chosen?: string; ownerWords: readonly string[]; unattended: boolean }): SendFrom {
  const sends = calls.filter(isSend);
  if (unattended || !sends.length || accounts.length < 2) return { ok: true };
  const said = named(ownerWords, accounts, sends.map(goesTo).join("\n"));
  const use = said === undefined ? accounts.find((one) => one.accountId === chosen) : said;
  if (!use) return { ok: false, ask: accounts };
  return sends.every((call) => accountOf(accounts, SENDS[call.slug]!, call.account) === use) ? { ok: true, chosen: use } : { ok: false, use };
}

export interface SendFromDeps {
  store: Store;
  /** The connected services as the relay last read them; undefined: not known. */
  held(): Services | undefined;
  /** Reads them again. */
  connected(): Promise<{ services: Services }>;
  /** The bot's Access and the owner's Rules let it use these tools with this account. */
  mayUse(botId: string, app: string, account: string, tools: string[]): boolean;
  /** The owner's own chat with the bot, in which nobody else wrote. */
  ownChat(botId: string, threadId: string): boolean;
  isOwners(message: Message): boolean;
  /** The accounts with the names the person knows them by, no two alike. */
  named(botId: string, accounts: { app: string; accountId: string; name?: string }[]): Promise<{ app: string; accountId: string; name: string }[]>;
  language(): string | undefined;
}

export interface SendRequest {
  botId: string;
  threadId: string;
  calls: readonly ConnectorCall[];
  request: { kind?: TurnKind; messageId?: string; stopped?: boolean } | undefined;
  /** One per turn. */
  turn: string;
  active(): boolean;
}

type Row = Record<string, unknown>;
const HELD = "This email was not sent, and nothing in this call was done.";
const STOP = "Stop here and end your turn; do not send it or try another way until they have answered.";
const listed = (accounts: readonly MailAccount[]) => accounts.map((one) => one.name).join(", ");

/** A press on the server's own question which address to send from. */
export const fromPressed = (store: Pick<Store, "messagesFor">, threadId: string, messageId: string, action: WidgetAction): Message | undefined =>
  (action.type === EMAIL_FROM ? store.messagesFor(threadId).find((message) => message.id === messageId && message.serverCard) : undefined);

export function createSendFrom(deps: SendFromDeps) {
  const { store } = deps;
  /** What each chat's running turn was already told. */
  const told = new Map<string, { turn: string; use?: true }>();
  let pressed: { botId: string; threadId: string; messageId: string; account: MailAccount } | undefined;

  const usable = (services: Services | undefined, botId: string, toolOf: (app: string) => string | undefined) => Object.entries(NEW_EMAIL).flatMap(([app, send]) => (services?.[app]?.accounts ?? [])
    .filter(({ id, status }) => /^active$/i.test(status) && deps.mayUse(botId, app, id, [toolOf(app) ?? send]))
    .map(({ id, alias }): MailAccount => ({ app, accountId: id, name: alias ?? "", ...(alias ? { alias } : {}) })));
  const withNames = async (botId: string, accounts: MailAccount[]): Promise<MailAccount[]> => {
    const all = await deps.named(botId, accounts.map(({ app, accountId, alias }) => ({ app, accountId, name: alias })));
    return accounts.map((one, i) => ({ ...one, name: all[i]!.name }));
  };
  const save = (botId: string, threadId: string, account: Pick<MailAccount, "app" | "accountId"> | undefined, at: number) => {
    const before = store.taskByThread(botId, threadId)?.sendFrom;
    if (before?.accountId !== account?.accountId || before?.at !== at) store.patchTask(botId, threadId, { sendFrom: { ...(account ? { app: account.app, accountId: account.accountId } : {}), at } });
  };

  const choicesOf = (message: Message): MailAccount[] => (message.serverCard && message.widget ? widgetActions(message.widget.root) : [])
    .flatMap(({ action }) => (action.type === EMAIL_FROM ? [action.payload as unknown as MailAccount] : []));
  function show(botId: string, threadId: string, accounts: MailAccount[], note?: Note, message?: Message): boolean {
    const bot = store.bot(botId);
    if (!bot) return false;
    const widget = sendFromCard(accounts, note, deps.language()).card;
    try {
      return createAgentCard({ store, bot, threadId, input: message ? { tool: "update_widget", widget_id: message.id, widget } : { tool: "show_widget", widget }, serverCard: true }).ok;
    } catch (error) {
      console.warn(`send from: the question could not be shown: ${errorName(error)}`);
      return false;
    }
  }
  const openIn = (path: Message[]) => path.findLastIndex((message) => choicesOf(message).length > 0);
  /** The choice was made another way: a press on the question now would have the bot send its email again. */
  function close(botId: string, threadId: string, { name }: MailAccount): void {
    const path = store.activePath(threadId), at = openIn(path);
    if (at >= 0) show(botId, threadId, [], { key: "watch.card.sendFromChosen", params: { account: name } }, path[at]);
  }
  /** One open question per chat: true when it is there, now or already. */
  function ask(botId: string, threadId: string, accounts: MailAccount[]): boolean {
    const path = store.activePath(threadId), at = openIn(path);
    if (at >= 0 && !path.slice(at).some(deps.isOwners)) return true;
    if (at >= 0) show(botId, threadId, [], undefined, path[at]);
    return show(botId, threadId, accounts);
  }

  /** The draft's new id where the bot still names the one a move of its From removed. */
  function moved({ botId, threadId, calls }: SendRequest): string | null {
    const ids = draftIdsIn(calls);
    const card = ids.length ? store.messagesFor(threadId).find(({ emailDraft }) => emailDraft?.botId === botId && emailDraft.moved?.some((id) => ids.includes(id)))?.emailDraft : undefined;
    return card ? `Nothing in this call was done. The person moved that draft to another of their addresses. It is now draft_id "${card.draftId}" with account "${card.account}". Use those.` : null;
  }

  async function judge(input: SendRequest): Promise<string | null> {
    const { botId, threadId, turn } = input;
    // An answer goes out from the account that got the email.
    const calls = input.calls.filter(isSend).flatMap((call) => {
      const draft = call.slug === GMAIL_SEND_DRAFT ? draftShown(store, threadId, String((call.arguments as Row | undefined)?.draft_id), botId) : undefined;
      return draft?.from?.reply ? [] : [{ ...call, account: call.account ?? draft?.account }];
    });
    if (!calls.length) return null;
    const toolOf = (app: string) => calls.find((call) => SENDS[call.slug] === app)?.slug;
    let all = usable(deps.held(), botId, toolOf);
    if (!all.length) return null;
    // Connected since: only then is it worth another read.
    if (calls.some((call) => call.account && !accountOf(all, SENDS[call.slug]!, call.account))) {
      all = await deps.connected().then(({ services }) => usable(services, botId, toolOf), () => all);
    }
    if (all.length < 2) return null;
    const accounts = await withNames(botId, all), saved = store.taskByThread(botId, threadId)?.sendFrom;
    const words = store.activePath(threadId).filter((message) => deps.isOwners(message) && !message.fromApp && message.at > (saved?.at ?? 0));
    const answer = sendFrom({ calls, accounts, chosen: saved?.accountId, ownerWords: words.map((message) => message.text ?? ""), unattended: false });
    const chosen = "use" in answer ? answer.use : "chosen" in answer ? answer.chosen : undefined;
    // These words were looked at: what they say about this email's own people must not count for the next one.
    save(botId, threadId, chosen, words.at(-1)?.at ?? saved?.at ?? 0);
    if (chosen) close(botId, threadId, chosen);
    if (answer.ok) return null;
    const before = told.get(threadId), again = before?.turn === turn ? before : undefined;
    told.set(threadId, { turn, ...("use" in answer ? { use: true as const } : {}) });
    if ("use" in answer) {
      return again?.use
        ? `${HELD} The person chose ${answer.use.name} for this chat (account "${answer.use.accountId}"), and you used another account again. Stop here and tell them that the email was not sent.`
        : `${HELD} In this chat the person sends from ${answer.use.name}. Send it once more with ${NEW_EMAIL[answer.use.app]} and account "${answer.use.accountId}"; if it was a draft, write the email there again. For an answer to an email, use the reply tool instead, from the account that got it.`;
    }
    if (!input.active()) return `${HELD} ${STOP}`;
    if (!ask(botId, threadId, accounts)) return `${HELD} The person has several addresses (${listed(accounts)}) and has not said which one to send from. Ask the person in your message, and wait. ${STOP}`;
    return again
      ? `${HELD} The person has not chosen the address yet. ${STOP}`
      : `${HELD} The person has several addresses (${listed(accounts)}), and a card in this chat now asks them which one to send from. You cannot choose it. ${STOP} You are told when they choose; then send the email once.`;
  }

  const gmailFor = (botId: string) => usable(deps.held(), botId, () => GMAIL_CREATE_DRAFT).filter((one) => one.app === "gmail");

  return {
    /** Why these calls may not go out, for the bot, or null. Only in a turn the person began, in their own chat. Never throws. */
    async refusal(input: SendRequest): Promise<string | null> {
      const { botId, threadId, request, calls } = input;
      if (!calls.some((call) => isSend(call) || call.slug === GMAIL_UPDATE_DRAFT)) return null;
      try {
        if (!request || request.stopped || (request.kind !== "person" && request.kind !== "continuation")) return null;
        const line = store.messagesFor(threadId).find((message) => message.id === request.messageId);
        if (!line || !deps.isOwners(line) || !deps.ownChat(botId, threadId)) return null;
        return moved(input) ?? await judge(input);
      } catch (error) {
        console.warn(`send from: not decided: ${errorName(error)}`);
        return `${HELD} It could not be checked which address the person wants it sent from. Ask the person in your message, and wait.`;
      }
    },

    /** What the draft card of these calls says about where the draft is; undefined where the person has no choice. Never throws. */
    async draftFrom(botId: string, threadId: string, calls: readonly ConnectorCall[]): Promise<EmailDraftFrom | undefined> {
      const call = calls.find(({ slug }) => isDraftTool(slug));
      try {
        if (!call || !deps.ownChat(botId, threadId)) return undefined;
        const args = (call.arguments ?? {}) as Row, shown = call.slug === GMAIL_UPDATE_DRAFT ? draftShown(store, threadId, String(args.draft_id), botId) : undefined;
        const all = usable(deps.held(), botId, () => undefined);
        if (all.length < 2) return undefined;
        const accounts = await withNames(botId, all), mine = accountOf(accounts, "gmail", call.account ?? shown?.account);
        if (!mine) return undefined;
        if (args.thread_id || shown?.from?.reply) return { name: mine.name, reply: true };
        if (call.slug === GMAIL_UPDATE_DRAFT && !shown?.from?.others) return { name: mine.name };
        const may = new Set(gmailFor(botId).map((one) => one.accountId));
        const others = accounts.filter((one) => one !== mine && may.has(one.accountId)).map(({ accountId, name }) => ({ account: accountId, name }));
        return { name: mine.name, others };
      } catch (error) {
        console.warn(`send from: a draft's account is not shown: ${errorName(error)}`);
        return undefined;
      }
    },

    /** The Gmail accounts a draft here may be moved to now, by the owner or an admin. */
    async accounts(auth: RequestAuth, botId: string, threadId: string): Promise<{ account: string; name: string }[]> {
      if (!ownerOrAdmin(auth) || !deps.ownChat(botId, threadId)) return [];
      return (await withNames(botId, gmailFor(botId))).map(({ accountId, name }) => ({ account: accountId, name }));
    },

    /** The person sent a draft from this account, or moved one there. Never throws. */
    async chosen(botId: string, threadId: string, account: string | undefined): Promise<void> {
      try {
        const found = deps.ownChat(botId, threadId) ? accountOf(usable(deps.held(), botId, () => GMAIL_CREATE_DRAFT), "gmail", account) : undefined;
        if (!found) return;
        save(botId, threadId, found, Date.now());
        close(botId, threadId, (await withNames(botId, [found]))[0]!);
      } catch (error) {
        console.warn(`send from: a choice was not kept: ${errorName(error)}`);
      }
    },

    /** Security invariant: only the owner or an admin chooses, and only on the server's own card, whose account is read from
     *  the stored message. Null lets the press go to the bot as a turn, which `pressRecords` then tells what was chosen. */
    serverPress(bot: { id: string }, threadId: string, messageId: string, action: WidgetAction, auth: RequestAuth): "handled" | "refused" | null {
      pressed = undefined;
      const message = fromPressed(store, threadId, messageId, action);
      if (!message) return null;
      if (!ownerOrAdmin(auth)) return "refused";
      const choices = choicesOf(message), account = choices.find((one) => one.accountId === (action.payload as { accountId?: unknown } | undefined)?.accountId);
      if (!account) return "handled";
      const services = deps.held(), now = usable(services, bot.id, () => undefined);
      if (services && !now.some((one) => one.accountId === account.accountId)) {
        show(bot.id, threadId, choices.filter((one) => now.some((other) => other.accountId === one.accountId)), { key: "watch.card.sendFromGone", params: { account: account.name } }, message);
        return "handled";
      }
      pressed = { botId: bot.id, threadId, messageId, account };
      return null;
    },

    /** Keeps the choice, once the turn is sure to start, and tells the bot. */
    pressRecords(bot: { id: string }, action: WidgetAction): string | null {
      const press = pressed;
      pressed = undefined;
      if (action.type !== EMAIL_FROM || !press || press.botId !== bot.id) return null;
      const { threadId, account } = press, message = store.messagesFor(threadId).find((one) => one.id === press.messageId);
      save(bot.id, threadId, account, Date.now());
      show(bot.id, threadId, [], { key: "watch.card.sendFromChosen", params: { account: account.name } }, message);
      return `The person chose to send from ${account.name}. The email that was held back has not been sent. Unless they said since that they do not want it, send it now, once, with ${NEW_EMAIL[account.app]} and account "${account.accountId}". Use that account for new emails in this chat until the person says otherwise.`;
    },

    /** An account (or all of an app's) is no longer connected. Words from before do not bring the choice back. */
    forgetAccount(app: string, accountId?: string): void {
      for (const bot of store.bots) for (const { threadId, sendFrom: choice } of bot.tasks ?? []) {
        if (choice?.app === app && (accountId === undefined || choice.accountId === accountId)) save(bot.id, threadId, undefined, choice.at);
      }
    },
  };
}
