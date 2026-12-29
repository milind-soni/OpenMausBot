// Which address an email goes from. With several email accounts the person says which, once per chat; until then a bot's
// new email is refused before it goes out and the chat asks. A bot naming an account is not the person's choice, and
// neither is a sentence that mentions one: no list of words tells "from work" and "not from work" apart in every language.
import type { EmailDraftFrom } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { widgetActions, type WidgetAction } from "../../shared/widget.ts";
import type { TurnKind } from "../agents-turn.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { draftIdsIn, draftShown, GMAIL_CREATE_DRAFT, GMAIL_SEND_DRAFT, GMAIL_UPDATE_DRAFT, isDraftTool } from "../email-draft-card.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Message, Store, TaskRecord } from "../store.ts";
import { EMAIL_FROM, sendFromCard } from "./card.ts";
import { errorName } from "./state.ts";
import type { Note } from "./types.ts";

interface MailAccount { app: string; accountId: string; name: string; alias?: string }
type Unnamed = { app: string; accountId: string; name?: string };
export type Services = Record<string, { accounts?: readonly { id: string; alias?: string; status: string }[] }>;
type Choice = NonNullable<TaskRecord["sendFrom"]>;

const NEW_EMAIL: Record<string, string> = { gmail: "GMAIL_SEND_EMAIL", outlook: "OUTLOOK_SEND_EMAIL" };
/** Every tool that sends a new email. A bot's own send of a draft is one: it would lead around the question. */
const SENDS: Record<string, string> = { GMAIL_SEND_EMAIL: "gmail", [GMAIL_SEND_DRAFT]: "gmail", OUTLOOK_SEND_EMAIL: "outlook", OUTLOOK_SEND_DRAFT: "outlook" };
const isSend = ({ slug }: ConnectorCall) => Object.hasOwn(SENDS, slug);

/** A message without its case and the punctuation at its end; a question mark stays, since that is no answer. */
const plain = (text: string) => text.trim().toLowerCase().replace(/[\s.!,;:。！，、…]+$/u, "");
/** The whole message is one of this account's names. */
const isName = (text: string, ...names: (string | undefined)[]) => names.some((name) => name && plain(name) === plain(text));

// These scripts put no space between a name and the next word.
const LETTER = "[[\\p{L}\\p{N}]--[\\p{scx=Hani}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Hang}\\p{scx=Thai}]]";
/** The message has one of this account's names in it, as a word of its own. */
const mentions = (text: string, { name, alias }: MailAccount) => [name, alias].some((one) => one?.trim()
  && new RegExp(`(?<!${LETTER})${one.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${LETTER})`, "iv").test(text));
/** The address a new email names as its sender, which may be another than its account's. */
function senderOf({ slug, arguments: args }: ConnectorCall): string | undefined {
  const from = slug === NEW_EMAIL.gmail ? (args as Row | undefined)?.from_email : undefined;
  return typeof from === "string" ? /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from : undefined;
}

/** The account a call uses, by id, then by alias, or else the app's only one. */
function accountOf(accounts: readonly MailAccount[], app: string, account: string | undefined): MailAccount | undefined {
  const mine = accounts.filter((one) => one.app === app), said = account?.trim().toLowerCase();
  if (!said) return mine.length === 1 ? mine[0] : undefined;
  return mine.find((one) => one.accountId.toLowerCase() === said) ?? mine.find((one) => one.alias?.trim().toLowerCase() === said);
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
  named(botId: string, accounts: Unnamed[]): Promise<{ app: string; accountId: string; name: string }[]>;
  /** The same without a read. */
  knownNames(accounts: Unnamed[]): { app: string; accountId: string; name: string }[];
  /** Moves the draft on a card here to another account, as a changed From on the card does. Null, or why it stays. */
  move(botId: string, threadId: string, draftId: string, account: string): Promise<string | null>;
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
  /** The check right before the call goes out: it holds the drafts the call names, so none can move. */
  last?: true;
}

type Row = Record<string, unknown>;
const HELD = "This email was not sent, and nothing in this call was done.";
const STOP = "Stop here and end your turn; do not send it or try another way until they have answered.";
const called = (one: Pick<MailAccount, "accountId" | "name">) => `${one.name} (account "${one.accountId}")`;
const noOutlook = (name: string, card: boolean) => `A Gmail draft can't go out from ${name}, an Outlook address. Tell the person that, and that they can ${card ? "press a Gmail address on the card in this chat or " : ""}ask for a new email from ${name}. Write a new one only when they ask for it.`;
const listed = (accounts: readonly MailAccount[]) => accounts.map(called).join(", ");

/** A press on the server's own question which address to send from. */
export const fromPressed = (store: Pick<Store, "messagesFor">, threadId: string, messageId: string, action: WidgetAction): Message | undefined =>
  (action.type === EMAIL_FROM ? store.messagesFor(threadId).find((message) => message.id === messageId && message.serverCard) : undefined);

export function createSendFrom(deps: SendFromDeps) {
  const { store } = deps;
  /** The turn in which each chat's bot was last told about its emails. */
  const told = new Map<string, string>();
  let pressed: { botId: string; threadId: string; messageId: string; account: MailAccount; gmail: MailAccount[] } | undefined;

  const usable = (services: Services | undefined, botId: string, toolOf: (app: string) => string | undefined) => Object.entries(NEW_EMAIL).flatMap(([app, send]) => (services?.[app]?.accounts ?? [])
    .filter(({ id, status }) => /^active$/i.test(status) && deps.mayUse(botId, app, id, [toolOf(app) ?? send]))
    .map(({ id, alias }): MailAccount => ({ app, accountId: id, name: alias ?? "", ...(alias ? { alias } : {}) })));
  const withNames = async (botId: string, accounts: MailAccount[]): Promise<MailAccount[]> => {
    const all = await deps.named(botId, accounts.map(({ app, accountId, alias }) => ({ app, accountId, name: alias })));
    return accounts.map((one, i) => ({ ...one, name: all[i]!.name }));
  };
  const saved = (botId: string, threadId: string): Choice | undefined => store.taskByThread(botId, threadId)?.sendFrom;
  const save = (botId: string, threadId: string, sendFrom: Choice | undefined) => { store.patchTask(botId, threadId, { sendFrom }); };
  /** The drafts that were held stay: the answer is about them. */
  function choose(botId: string, threadId: string, { app, accountId, name }: MailAccount): void {
    const { drafts } = saved(botId, threadId) ?? {};
    save(botId, threadId, { app, accountId, name, ...(drafts ? { drafts } : {}) });
    close(botId, threadId, name);
  }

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
  function close(botId: string, threadId: string, name: string): void {
    const path = store.activePath(threadId), at = openIn(path);
    if (at >= 0) show(botId, threadId, [], { key: "watch.card.sendFromChosen", params: { account: name } }, path[at]);
  }
  /** One open question per chat. "open": it is there already. */
  function ask(botId: string, threadId: string, accounts: MailAccount[], now: MailAccount | undefined): "asked" | "open" | false {
    const path = store.activePath(threadId), at = openIn(path);
    if (at >= 0 && !path.slice(at).some(deps.isOwners)) return "open";
    if (at >= 0) show(botId, threadId, [], undefined, path[at]);
    return show(botId, threadId, accounts, now && { key: "watch.card.sendFromChosen", params: { account: now.name } }) && "asked";
  }

  /** The draft's new id where the bot still names the one a move of its From removed. */
  function moved({ botId, threadId, calls }: SendRequest): string | null {
    const ids = draftIdsIn(calls);
    const card = ids.length ? store.messagesFor(threadId).find(({ emailDraft }) => emailDraft?.botId === botId && emailDraft.moved?.some((id) => ids.includes(id)))?.emailDraft : undefined;
    return card ? `Nothing in this call was done. The person moved that draft to another of their addresses. It is now draft_id "${card.draftId}" with account "${card.account}". Use those.` : null;
  }

  /** A draft the question was about goes to the chosen account before it is sent. What the bot is told. */
  async function moveHeld({ botId, threadId }: SendRequest, draftId: string, to: MailAccount): Promise<string> {
    const why = await deps.move(botId, threadId, draftId, to.accountId);
    if (why) {
      const choice = saved(botId, threadId);
      // The next try asks again: they may rather send it from where it is.
      save(botId, threadId, { ...choice, drafts: choice?.drafts?.map((one) => (one.id === draftId ? { ...one, stays: true } : one)) });
      return `Draft "${draftId}" could not be moved to ${to.name}: ${why} Tell the person that it was not sent, and why.`;
    }
    const now = store.messagesFor(threadId).find(({ emailDraft }) => emailDraft?.botId === botId && emailDraft.moved?.includes(draftId))?.emailDraft;
    return `The person chose ${to.name}, so their draft was moved there. It is now draft_id "${now?.draftId}" with account "${to.accountId}". Send that one, once, with ${GMAIL_SEND_DRAFT}.`;
  }

  async function judge(input: SendRequest): Promise<string | null> {
    const { botId, threadId, turn } = input;
    // An answer goes out from the account that got the email.
    const calls = input.calls.filter(isSend).flatMap((call) => {
      const id = call.slug === GMAIL_SEND_DRAFT ? String((call.arguments as Row | undefined)?.draft_id) : undefined, card = id ? draftShown(store, threadId, id, botId) : undefined;
      return card?.from?.reply ? [] : [{ app: SENDS[call.slug]!, slug: call.slug, id, card, account: card?.from?.account ?? call.account ?? card?.account, sender: senderOf(call) }];
    });
    if (!calls.length) return null;
    const toolOf = (app: string) => calls.find((call) => call.app === app)?.slug;
    let all = usable(deps.held(), botId, toolOf);
    if (!all.length) return null;
    // Connected since: only then is it worth another read.
    if (calls.some((call) => call.account && !accountOf(all, call.app, call.account))) {
      all = await deps.connected().then(({ services }) => usable(services, botId, toolOf), () => all);
    }
    if (all.length < 2) return null;
    const accounts = await withNames(botId, all), path = store.activePath(threadId), asked = openIn(path), question = path[asked];
    const newest = path.findLastIndex((message) => deps.isOwners(message) && !message.fromApp), line = path[newest], words = line?.text ?? "";
    // A line that waited while the bot worked counts from when it was typed: what appeared since, the person had not seen.
    const saw = (message: Message) => line?.typedAt === undefined || line.typedAt > message.at;
    const offered = question ? choicesOf(question) : [];
    let open = question !== undefined;
    if (question && newest > asked && saw(question) && (!line!.replyToId || line!.replyToId === question.id)) {
      const [one, another] = offered.flatMap((choice) => {
        const now = accounts.find(({ accountId }) => accountId === choice.accountId);
        return now && isName(words, choice.name, now.name, now.alias) ? [now] : [];
      });
      if (one && !another) {
        choose(botId, threadId, one);
        open = false;
      }
    }
    let choice = saved(botId, threadId);
    const now = accounts.find((one) => one.accountId === choice?.accountId);
    // The bot may no longer use it: were it allowed again later, the person is asked anew.
    if (choice?.accountId && !now) save(botId, threadId, choice = choice.drafts ? { drafts: choice.drafts } : {});
    // A question that does not offer the chosen address is only about a draft that can't go from there: the choice stands.
    const answered = now && !(open && offered.some((one) => one.accountId === now.accountId)) ? now : undefined;
    const wrong = calls.map((call) => {
      const own = accountOf(accounts, call.app, call.account), other = own && call.sender ? accounts.find((one) => one !== own && isName(call.sender!, one.name, one.alias)) : undefined;
      return { ...call, mine: other ?? own, other, held: choice?.drafts?.find((one) => one.id === call.id) };
    }).filter(({ id, card, mine, held }) => {
      // The person's newest words came after its card said where it goes from: "send it". Not when they chose or named another account.
      const seen = mine && card?.from && path.slice(0, Math.max(newest, 0)).some((message) => message.emailDraft?.draftId === id && message.emailDraft?.botId === botId && saw(message));
      const elsewhere = mine && !isName(words, mine.name, mine.alias) && accounts.some((one) => one !== mine && mentions(words, one));
      if (mine && mine === answered) return seen && elsewhere;
      return !seen || (held && answered) || elsewhere;
    });
    if (!wrong.length) {
      // The new email they asked for takes the held draft's place: a late press must not send that one too.
      if (input.last && open && answered && calls.some((call) => !call.id)) {
        close(botId, threadId, answered.name);
        save(botId, threadId, { app: answered.app, accountId: answered.accountId, name: answered.name });
      }
      return null;
    }

    const again = told.get(threadId) === turn, unnamed = wrong.find((call) => !call.account && !call.mine && (call.id || answered?.app === call.app));
    told.set(threadId, turn);
    if (unnamed) {
      const said = unnamed.id ? `Name the account that holds draft "${unnamed.id}".` : `This chat sends from ${called(answered!)}: name that account.`;
      return again ? `${HELD} ${said} You named none again. Stop here and tell the person that the email was not sent.` : `${HELD} ${said}`;
    }
    if (!input.active()) return `${HELD} ${STOP}`;
    if (answered?.app === "gmail" && wrong.every(({ held, mine }) => held && !held.stays && mine !== answered)) {
      if (input.last) return `${HELD} The person chose ${answered.name} meanwhile. Make the same call once more.`;
      const said: string[] = [];
      for (const { id } of wrong) said.push(await moveHeld(input, id!, answered));
      return `${HELD} ${said.join(" ")}`;
    }
    const stuck = now !== undefined && now.app !== "gmail" && wrong.some((call) => call.id);
    const shown = ask(botId, threadId, stuck ? accounts.filter((one) => one.app === "gmail") : accounts, now);
    if (!shown) return `${HELD} The person has several addresses (${listed(accounts)}) and has to choose one, but they could not be asked now. Tell the person that it was not sent, and that they can ask again. ${STOP}`;
    const drafts = [...(shown === "open" ? choice?.drafts ?? [] : []), ...wrong.flatMap(({ id, account }) => (id ? [{ id, account: account! }] : []))].filter((one, i, list) => list.findIndex(({ id }) => id === one.id) === i);
    if (drafts.length || choice?.drafts) save(botId, threadId, { ...choice, drafts });
    if (stuck) return `${HELD} ${noOutlook(now.name, true)} ${STOP}`;
    const other = wrong.find((call) => call.other)?.other;
    const uses = `${other ? ` The from_email of this call is another of their addresses: ${called(other)}.` : ""}${now ? ` This chat sends from ${called(now)} now.` : ""}`;
    return again
      ? `${HELD} The person has not chosen the address yet.${uses} ${STOP}`
      : `${HELD} The person has several addresses: ${listed(accounts)}. A card in this chat now asks them which one to send from.${uses} You cannot choose it. ${STOP} You are told when they choose, or they answer with one of these addresses; then send the email once, from that account.`;
  }

  const gmailFor = (services: Services | undefined, botId: string) => usable(services, botId, () => GMAIL_CREATE_DRAFT).filter((one) => one.app === "gmail");

  /** The person sent a draft from this Gmail account, or moved one there. Never throws. */
  function chosen(botId: string, threadId: string, { account, name }: Pick<EmailDraftFrom, "account" | "name">): void {
    try {
      if (deps.ownChat(botId, threadId)) choose(botId, threadId, { app: "gmail", accountId: account, name });
    } catch (error) {
      console.warn(`send from: a choice was not kept: ${errorName(error)}`);
    }
  }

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

    /** What the draft card of these calls says about where the draft is; undefined where the person has no choice.
     *  `inThread`: the thread Gmail says it is in. Never throws. */
    draftFrom(botId: string, threadId: string, calls: readonly ConnectorCall[], inThread: string | undefined): EmailDraftFrom | undefined {
      const call = calls.find(({ slug }) => isDraftTool(slug));
      try {
        if (!call || !deps.ownChat(botId, threadId)) return undefined;
        const args = (call.arguments ?? {}) as Row, shown = call.slug === GMAIL_UPDATE_DRAFT ? draftShown(store, threadId, String(args.draft_id), botId) : undefined;
        // An address that appears now was not there when the person last wrote.
        if (shown && !shown.from) return undefined;
        const all = usable(deps.held(), botId, () => undefined);
        if (all.length < 2) return undefined;
        const accounts = deps.knownNames(all.map(({ app, accountId, alias }) => ({ app, accountId, name: alias })));
        const mine = accounts[all.indexOf(accountOf(all, "gmail", shown?.from?.account ?? call.account)!)];
        if (!mine) return undefined;
        const from = { account: mine.accountId, name: mine.name };
        // A thread that only a new draft made has no email in it to answer.
        const own = store.messagesFor(threadId).some(({ emailDraft: one }) => one?.botId === botId && one.threadId === args.thread_id && one.from?.others && !one.sentAt);
        // An id this mailbox does not have, or a new subject, gives a new thread: then it answers nothing.
        const asked = inThread !== undefined && inThread === args.thread_id && !own;
        const known = call.slug === GMAIL_CREATE_DRAFT || shown?.from?.others || shown?.from?.reply;
        if ((known && asked) || (shown?.from?.reply && (inThread ?? args.thread_id ?? shown.threadId) === shown.threadId)) return { ...from, reply: true };
        if (call.slug === GMAIL_UPDATE_DRAFT && !shown?.from?.others) return from;
        const may = new Set(gmailFor(deps.held(), botId).map((one) => one.accountId));
        return { ...from, others: accounts.filter((one) => one !== mine && may.has(one.accountId)).map(({ accountId, name }) => ({ account: accountId, name })) };
      } catch (error) {
        console.warn(`send from: a draft's account is not shown: ${errorName(error)}`);
        return undefined;
      }
    },

    /** These draft calls ran and their card shows it. One that was sent is the choice; the bot's answer does not wait for
     *  the addresses, which come onto the cards once they are read. Never throws. */
    drafted(botId: string, threadId: string, calls: readonly ConnectorCall[]): void {
      try {
        for (const { slug, arguments: args } of calls) {
          const card = slug === GMAIL_SEND_DRAFT ? draftShown(store, threadId, String((args as Row | undefined)?.draft_id), botId) : undefined;
          if (card?.sentAt && card.from && !card.from.reply) chosen(botId, threadId, card.from);
        }
        const all = calls.some(({ slug }) => isDraftTool(slug)) && deps.ownChat(botId, threadId) ? usable(deps.held(), botId, () => undefined) : [];
        if (all.length < 2) return;
        void withNames(botId, all).then((accounts) => {
          const named = <T extends { account: string; name: string }>(one: T): T => ({ ...one, name: accounts.find(({ accountId }) => accountId === one.account)?.name ?? one.name });
          for (const { id, emailDraft: card } of store.messagesFor(threadId)) {
            if (card?.botId !== botId || !card.from || card.sentAt) continue;
            const from = { ...named(card.from), ...(card.from.others ? { others: card.from.others.map(named) } : {}) };
            if (JSON.stringify(from) !== JSON.stringify(card.from)) store.patchMessage(threadId, id, { emailDraft: { ...card, from } });
          }
        }).catch((error: unknown) => { console.warn(`send from: the addresses are not shown: ${errorName(error)}`); });
      } catch (error) {
        console.warn(`send from: a draft was missed: ${errorName(error)}`);
      }
    },

    /** The Gmail accounts a draft here may be moved to now, by the owner or an admin. Throws when they cannot be read. */
    async accounts(auth: RequestAuth, botId: string, threadId: string): Promise<{ account: string; name: string }[]> {
      if (!ownerOrAdmin(auth) || !deps.ownChat(botId, threadId)) return [];
      const services = deps.held() ?? (await deps.connected()).services;
      return (await withNames(botId, gmailFor(services, botId))).map(({ accountId, name }) => ({ account: accountId, name }));
    },

    chosen,

    /** For the bot's instructions: which address this chat sends from, or "". */
    sendsFrom(botId: string, threadId: string): string {
      const choice = saved(botId, threadId);
      if (!choice?.app || !choice.accountId || !choice.name || !deps.mayUse(botId, choice.app, choice.accountId, [NEW_EMAIL[choice.app]!]) || !deps.ownChat(botId, threadId)) return "";
      return `\nIn this chat the person sends new emails from ${called({ accountId: choice.accountId, name: choice.name })}. Name that account when you send one. Only when they ask for another address, name that one; a card then asks them.`;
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
      pressed = { botId: bot.id, threadId, messageId, account, gmail: choices.filter((one) => one.app === "gmail") };
      return null;
    },

    /** Keeps the choice, once the turn is sure to start, and tells the bot. */
    pressRecords(bot: { id: string }, action: WidgetAction): string | null {
      const press = pressed;
      pressed = undefined;
      if (action.type !== EMAIL_FROM || !press || press.botId !== bot.id) return null;
      const { threadId, account, gmail } = press;
      choose(bot.id, threadId, account);
      const drafts = saved(bot.id, threadId)?.drafts ?? [], ids = drafts.map((one) => `draft_id "${one.id}" with account "${one.account}"`).join(", ");
      const next = "Use the chosen account for new emails in this chat until the person asks for another.";
      if (drafts.length && account.app !== "gmail") {
        const shown = gmail.length > 0 && show(bot.id, threadId, gmail, { key: "watch.card.sendFromChosen", params: { account: account.name } });
        return `The person chose to send from ${account.name}. Nothing that was held back has been sent. ${noOutlook(account.name, shown)} If a new email that was no draft was held back too, send that one now, once, with ${NEW_EMAIL[account.app]} and account "${account.accountId}". ${next}`;
      }
      return [
        `The person chose to send from ${account.name}. Nothing that was held back has been sent. Unless they said since that they do not want it, send everything that was held back now, each email once: a new one with ${NEW_EMAIL[account.app]} and account "${account.accountId}".`,
        ids && `A draft that was held goes out as it is, with ${GMAIL_SEND_DRAFT}: ${ids}. If it is in another account, that call moves it to ${account.name} first and tells you its new id.`,
        "Never write a held draft anew as another email.",
        next,
      ].filter(Boolean).join(" ");
    },

    /** An account (or all of an app's) is no longer connected. */
    forgetAccount(app: string, accountId?: string): void {
      for (const bot of store.bots) for (const { threadId, sendFrom: choice } of bot.tasks ?? []) {
        if (choice?.app === app && (accountId === undefined || choice.accountId === accountId)) save(bot.id, threadId, undefined);
      }
    },
  };
}
