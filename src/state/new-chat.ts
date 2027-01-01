import type { Dispatch } from "react";
import { noteNewChatLanding, noteUnsentNewChat, unsentNewChats, type UnsentNewChat } from "@/lib/drafts";
import { isBotLimitRefusal } from "@/lib/bot-limit";
import { randomUuid } from "@/lib/random-uuid";
import { isNoAiRefusal } from "./chat-error";
import { optimisticUserMessage } from "./optimistic-send";
import type { Action, AppState, Bot, Message, ModelSelection } from "./store";
import { rememberOwnChat, teamChats } from "./team-chats";
import { approvalModeFor, levelWithin, threadApproval, type ApprovalMode } from "../../shared/approval-mode";

/** The first message sent in a blank chat, drawn at once while its conversation is made; `failed` when that could not be. */
export type NewChatPending = { message: Message; failed?: string };
/** A blank new chat with one bot: shown in place of its open conversation and made into one by the first send. */
export type NewChat = { session: number; botId: string; projectId?: string; held: HeldAction[]; pending?: NewChatPending };
type HeldAction = Extract<Action, { type: "setModel" } | { type: "updateTask" }>;
type SendAction = Extract<Action, { type: "send" }>;
const heldModel = (action: HeldAction) => action.type === "setModel" ? action.selection : action.patch.modelSelection;
const resetsApproval = (action: HeldAction) => action.type === "setModel" ? action.resetApprovalToAsk : action.patch.resetApprovalToAsk;

/** The choices a conversation still needs when it was created on the model the last of `held` picked:
 * no model, and no approval level that a later Ask reset replaced. */
function settingsBesideReplacement(held: HeldAction[]): HeldAction[] {
  const lastReset = held.findLastIndex(resetsApproval);
  return held.flatMap((action, index) => {
    if (action.type === "setModel") return [];
    const { modelSelection: _applied, resetApprovalToAsk: _reset, ...patch } = action.patch;
    if (index <= lastReset) {
      delete patch.approvalMode;
      delete patch.autoApprove;
      delete patch.acknowledgeLocalAuto;
    }
    return Object.keys(patch).length ? [{ ...action, patch }] : [];
  });
}
/** Makes the conversation a bot's blank chat stands for, as its first send would, and answers with its thread. */
export type MakeNewChatAction = { type: "makeNewChat"; botId: string; threadId: string; onMade: (threadId: string) => void; onError?: () => void };
/** `prepareNewChat`: the person is typing in the bot's blank chat, so its conversation may be made and its engine started
 * ahead of the send. `retryNewChat`: send again the first message that could not start the conversation. */
export type NewChatAction = MakeNewChatAction | { type: "prepareNewChat"; botId: string } | { type: "retryNewChat"; botId: string }
  | { type: "newChatPending"; session: number; pending: NewChatPending | null };

const THREAD_PREFIX = "new-chat-";
export const newChatThreadId = (botId: string) => `${THREAD_PREFIX}${botId}`;
export const isNewChatThread = (threadId: unknown): threadId is string => typeof threadId === "string" && threadId.startsWith(THREAD_PREFIX);

const unsentIn = (botId: string) => unsentNewChats(`bot:${botId}:${newChatThreadId(botId)}`);
/** The folder a blank chat belongs to; none once the person has deleted that folder. */
const folderOf = (bot: Pick<Bot, "projects">, chat?: UnsentNewChat) => bot.projects?.find((project) => project.id === chat?.projectId)?.id;

/** Opens the bot's blank chat again, as it was left, when a message sent there still waits to be sent; false when none does. */
export function reopenUnsentNewChat(dispatch: (action: Action) => void, bot: Pick<Bot, "id" | "projects">): boolean {
  const waiting = unsentIn(bot.id);
  if (!waiting.length) return false;
  const left = waiting.at(-1);
  dispatch({ type: "newTask", botId: bot.id, projectId: folderOf(bot, left), left });
  return true;
}

const LEAVING = new Set<Action["type"]>(["select", "switchTask", "taskSwitched", "newGroupTask", "switchGroupTask", "showRoutines", "showTeamMap", "showFiles", "showWebPanel", "showPublishedApps", "showSkillBurgers", "showTeamFiles", "showTeam", "showTeamBots", "showDirect", "showAnnouncements"]);

/** The reducer's first step: `done` when the action belongs to the blank chat alone and the rest of the reducer must not
 * see it. */
export function reduceNewChat(state: AppState, action: Action): [state: AppState, done: boolean] {
  const open = state.newChat ?? null;
  if (action.type === "newChatPending") {
    if (open?.session !== action.session) return [state, true];
    const { pending: _pending, ...rest } = open;
    return [{ ...state, newChat: action.pending ? { ...rest, pending: action.pending } : rest }, true];
  }
  if (action.type === "newTask" && action.cwd === undefined) {
    if (open?.botId === action.botId && open.projectId === action.projectId) return [state, false];
    // Another folder is a blank chat of its own: the conversation made ahead for the last one, or still being made by its
    // first send, stays out of it, and so do the choices made there.
    return [{ ...state, newChat: { session: action.blankChat ?? 0, botId: action.botId, projectId: action.projectId, held: (action.left?.held ?? []) as HeldAction[] } }, false];
  }
  if ("threadId" in action && isNewChatThread(action.threadId)) {
    const held = open && action.threadId === newChatThreadId(open.botId) && (action.type === "setModel" || action.type === "updateTask");
    return [held ? { ...state, newChat: { ...open, held: [...open.held, action] } } : state, true];
  }
  if (open && LEAVING.has(action.type) && (action.type !== "taskSwitched" || action.bot.id === open.botId)) return [{ ...state, newChat: null }, false];
  return [state, false];
}

/** The bot as the chat draws it while its blank chat is open: no messages, not busy, the choices made so far. */
export function newChatBot(bot: Bot, open: NewChat | null | undefined): Bot {
  if (open?.botId !== bot.id) return bot;
  const pending = open.pending ? [open.pending.failed ? { ...open.pending.message, id: unsentMessageId(open.pending.message) } : open.pending.message] : [];
  let shown: Bot = {
    ...bot, modelSelection: bot.newThreadModel ?? bot.modelSelection, threadId: newChatThreadId(bot.id), messages: pending, activeLeafId: pending[0]?.id ?? null, hasMore: false, busy: false, activity: undefined,
    turnStartedAt: null, waitingForTeammates: false, pinnedMessageId: undefined, awaitingThreadSnapshot: false, switchingTo: undefined,
  };
  for (const held of open.held) {
    if (held.type === "setModel") shown = { ...shown, modelSelection: held.selection };
    else {
      const { modelSelection, approvalMode, autoApprove } = held.patch;
      shown = { ...shown, ...(modelSelection ? { modelSelection } : {}), ...(approvalMode ? { approvalMode } : {}), ...(autoApprove === undefined ? {} : { autoApprove }) };
    }
  }
  return shown;
}

const levelShown = (bot: Bot | undefined, chat: NewChat): ApprovalMode => bot ? approvalModeFor(newChatBot(bot, chat)) : "ask";
const looser = (now: ApprovalMode, sentUnder: ApprovalMode) => now !== "ask" && !levelWithin(now, sentUnder);
/** Every engine takes Ask, and no level is stricter. */
const askFirst = (botId: string, threadId: string): HeldAction => ({ type: "updateTask", botId, threadId, patch: { approvalMode: "ask" } });

/** A first message that could not start its conversation is no longer waiting: the chat stops showing it as on its way,
 * and it is still no message to edit, branch from or answer again. */
const unsentMessageId = (message: Message) => `optimistic-unsent-${message.sendId ?? message.id}`;

type Effects = {
  state: () => AppState;
  rawDispatch: Dispatch<Action>;
  dispatch: Dispatch<Action>;
  /** `key`: the blank chat's own, so making its conversation twice (ahead, then at the send) makes one. `task` is that
   * conversation; `bot` shows whichever one is the bot's active one, which another device may have changed. */
  create: (botId: string, projectId: string | undefined, key: string, replacement?: ModelSelection) => Promise<{ bot: Bot; task?: { threadId: string } & Pick<Bot, "approvalMode" | "autoApprove">; replacementApplied?: true }>;
  /** Makes the conversation ahead, kept out of the lists until it has a message; answers null where the server does not. */
  prepare: (botId: string, projectId: string | undefined, key: string) => Promise<{ prepared?: string | null }>;
  /** Removes a conversation made ahead that its blank chat never sent into. */
  discard: (botId: string, threadId: string) => Promise<unknown>;
  navigated: (botId: string) => void;
  showError: (error: unknown) => void;
  /** Settles once the conversation's held settings (approval mode, model) are saved, as a send waits for them. */
  settled: (botId: string, threadId: string) => Promise<unknown>;
};

/** The store's effects for the blank chat, answering true for an action they took. While a bot's blank chat is open, a
 * send to the conversation it covers goes into the blank chat too. The first send makes the conversation, once per blank
 * chat however many arrive while it is being made, then each is sent into it. The conversation opens only if the person
 * is still in that blank chat when it is made. A Live call started in the blank chat makes it the same way.
 *
 * A message sent again carries the blank chat it was written in (`newChat`) and goes into that one: the open blank chat
 * when it is the same, else one never shown, so what is open and typed there stays as it is.
 *
 * Security: no message runs at a looser approval level than the chat showed when it was sent. A conversation found
 * looser is set to Ask before the message, which waits for that to be saved. */
export function createNewChat(effects: Effects) {
  const making = new Map<number, Promise<{ threadId: string; level: ApprovalMode }>>(), heldWhileMaking = new Map<number, HeldAction[]>();
  const keys = new Map<number, string>(), prepared = new Map<number, { botId: string; threadId: Promise<string | null> }>();
  const firstSends = new Map<number, SendAction>(), failed = new Set<number>();
  let sessions = 0;
  const botOf = (botId: string) => effects.state().bots.find((bot) => bot.id === botId);
  const keyOf = (session: number) => keys.get(session) ?? keys.set(session, randomUuid()).get(session)!;
  /** The blank chat whose conversation is being made with `key`: another message for it waits for that one. */
  const beingMade = (key?: string) => key ? [...making.keys()].find((session) => keys.get(session) === key) : undefined;
  /** A blank chat left without a send: the conversation it made ahead goes. */
  const leftBehind = () => {
    const open = effects.state().newChat?.session;
    for (const [session, ahead] of prepared) {
      if (session === open || making.has(session)) continue;
      prepared.delete(session);
      void ahead.threadId.then((threadId) => (threadId ? effects.discard(ahead.botId, threadId) : undefined)).catch(() => {});
    }
    for (const session of [...keys.keys(), ...firstSends.keys()]) {
      if (session === open || making.has(session)) continue;
      if (failed.delete(session)) firstSends.get(session)?.onError?.(true);
      keys.delete(session);
      firstSends.delete(session);
    }
  };
  const make = (open: NewChat) => {
    heldWhileMaking.set(open.session, open.held);
    const ahead = prepared.get(open.session)?.threadId ?? Promise.resolve(null);
    const team = teamChats()?.teamId;
    let submitted: HeldAction | undefined;
    const made = ahead.catch(() => null).then(() => {
      const held = heldWhileMaking.get(open.session) ?? open.held;
      submitted = held.findLast(heldModel);
      return effects.create(open.botId, open.projectId, keyOf(open.session), submitted && heldModel(submitted));
    }).then(({ bot, task, replacementApplied }) => {
      const threadId = task?.threadId ?? bot.threadId;
      prepared.delete(open.session);
      if (team) rememberOwnChat(team, threadId);
      const now = effects.state().newChat;
      if (now?.session === open.session && now.botId === open.botId) {
        if (bot.threadId === threadId) effects.dispatch({ type: "taskSwitched", bot });
        else {
          effects.dispatch({ type: "botPatched", bot });
          effects.dispatch({ type: "switchTask", botId: bot.id, threadId });
        }
      }
      const all = heldWhileMaking.get(open.session) ?? open.held;
      const applied = replacementApplied && submitted ? all.indexOf(submitted) + 1 : 0;
      const held = [...settingsBesideReplacement(all.slice(0, applied)), ...all.slice(applied)];
      let reset: ReturnType<typeof heldModel>;
      held.forEach((action, index) => {
        const selection = heldModel(action);
        if (!selection) {
          reset = undefined;
          effects.dispatch({ ...action, threadId });
          return;
        }
        if (reset?.instanceId !== selection.instanceId || reset?.model !== selection.model) reset = undefined;
        if (resetsApproval(action)) reset = selection;
        const next = held[index + 1];
        if (!next || !heldModel(next)) {
          effects.dispatch({ ...action, threadId,
            ...(reset ? action.type === "setModel" ? { resetApprovalToAsk: true } : { patch: { ...action.patch, resetApprovalToAsk: true } } : {}) });
        } else if (action.type === "updateTask") {
          const { modelSelection: _superseded, resetApprovalToAsk: _reset, ...patch } = action.patch;
          if (Object.keys(patch).length) effects.dispatch({ ...action, patch, threadId });
        }
      });
      const at = threadApproval(task ?? bot.tasks?.find((each) => each.threadId === threadId) ?? {}, bot);
      return { threadId, level: levelShown({ ...bot, ...at }, { ...open, held: all }) };
    });
    making.set(open.session, made);
    void made.finally(() => {
      making.delete(open.session);
      heldWhileMaking.delete(open.session);
      if (prepared.has(open.session)) leftBehind();
    }).catch(() => {});
    return made;
  };
  /** The conversation `chat` stands for, no looser than the chat shows now. */
  const conversation = (chat: NewChat) => {
    const shown = levelShown(botOf(chat.botId), chat);
    return (making.get(chat.session) ?? make(chat)).then(({ threadId, level }) => {
      if (looser(level, shown)) effects.dispatch(askFirst(chat.botId, threadId));
      return threadId;
    });
  };
  const sendInto = (chat: NewChat, action: SendAction) => {
    const made = conversation(chat);
    const newChat = { projectId: chat.projectId, held: chat.held, key: keyOf(chat.session), level: levelShown(botOf(chat.botId), chat) };
    const sending = { ...action, threadId: newChatThreadId(chat.botId), newChat, startedAt: Date.now(), sendId: action.sendId ?? randomUuid() };
    noteUnsentNewChat(sending.sendId, newChat);
    const first = effects.state().newChat?.session === chat.session && (!chat.pending || chat.pending.failed) ? sending : null;
    if (first) {
      firstSends.set(chat.session, first);
      effects.rawDispatch({ type: "newChatPending", session: chat.session, pending: { message: optimisticUserMessage(first.text, first.sendId) } });
    }
    made.then((threadId) => {
      noteNewChatLanding(sending.sendId, threadId);
      effects.dispatch({ ...sending, threadId });
    }, (error: unknown) => {
      const still = effects.state().newChat;
      // A refusal the app explains elsewhere (the bot limit, no AI to answer) gives the message back as before.
      if (first && still?.session === chat.session && still.pending?.message.sendId === first.sendId && !isBotLimitRefusal(error) && !isNoAiRefusal(error)) {
        failed.add(chat.session);
        effects.rawDispatch({ type: "newChatPending", session: chat.session, pending: { message: still.pending.message, failed: error instanceof Error ? error.message : String(error) } });
        return;
      }
      if (first && still?.session === chat.session) effects.rawDispatch({ type: "newChatPending", session: chat.session, pending: null });
      effects.showError(error);
      sending.onError?.(still?.session !== chat.session);
    });
  };
  /** The blank chat a waiting message was written in, as it was left. */
  const asLeft = (session: number, botId: string, left: UnsentNewChat): NewChat => {
    if (left.key) keys.set(session, left.key);
    const bot = botOf(botId), chat = { session, botId, projectId: bot && folderOf(bot, left), held: left.held as HeldAction[] };
    return left.level && looser(levelShown(bot, chat), left.level) ? { ...chat, held: [...chat.held, askFirst(botId, newChatThreadId(botId))] } : chat;
  };
  /** Sends a waiting message again. False when its conversation exists, which takes it as any other. */
  const sendAgain = (action: SendAction, left: UnsentNewChat): boolean => {
    const bot = botOf(action.botId), chat = asLeft(beingMade(left.key) ?? ++sessions, action.botId, left);
    const sentUnder = left.level ?? levelShown(bot, chat);
    if (!isNewChatThread(action.threadId)) {
      const task = bot?.tasks?.find((each) => each.threadId === action.threadId);
      if (bot && task && looser(approvalModeFor(threadApproval(task, bot)), sentUnder)) effects.dispatch(askFirst(bot.id, task.threadId));
      return false;
    }
    const open = effects.state().newChat, own = open?.botId === action.botId && keyOf(open.session) === left.key;
    if (own && looser(levelShown(bot, open), sentUnder)) run(askFirst(action.botId, action.threadId));
    sendInto(own ? effects.state().newChat! : chat, action);
    return true;
  };
  const run = (action: Action): boolean => {
    const state = effects.state(), open = state.newChat;
    if (action.type === "newTask" && action.cwd === undefined) {
      const bot = botOf(action.botId);
      const waiting = action.left ?? (bot && unsentIn(bot.id).findLast((each) => each && folderOf(bot, each) === action.projectId));
      const left = waiting && !beingMade(waiting.key) ? asLeft(++sessions, action.botId, waiting) : undefined;
      effects.navigated(action.botId);
      effects.rawDispatch({ ...action, blankChat: left?.session ?? ++sessions, left });
      focusComposer();
      return true;
    }
    if (action.type === "prepareNewChat" || action.type === "retryNewChat") {
      if (open?.botId !== action.botId) return true;
      if (action.type === "retryNewChat") {
        const first = firstSends.get(open.session);
        if (first && open.pending?.failed) { failed.delete(open.session); run(first); }
        return true;
      }
      if (!making.has(open.session) && !prepared.has(open.session) && !open.pending) {
        prepared.set(open.session, { botId: open.botId, threadId: effects.prepare(open.botId, open.projectId, keyOf(open.session)).then((answer) => answer.prepared ?? null, () => null) });
      }
      return true;
    }
    if (action.type === "send" && action.newChat) return sendAgain(action, action.newChat);
    const intoBlank = action.type === "send" && !action.inPanel && open?.botId === action.botId && action.threadId === botOf(action.botId)?.threadId;
    if (!intoBlank && !("threadId" in action && isNewChatThread(action.threadId))) return false;
    if (action.type !== "send" && action.type !== "makeNewChat") {
      effects.rawDispatch(action);
      const after = effects.state().newChat;
      if (after && heldWhileMaking.has(after.session)) heldWhileMaking.set(after.session, after.held);
      return true;
    }
    if (open?.botId !== action.botId) action.onError?.();
    else if (action.type === "send") sendInto(open, action);
    else {
      conversation(open).then((threadId) => effects.settled(action.botId, threadId).then(() => action.onMade(threadId)))
        .catch((error: unknown) => {
          action.onError?.();
          effects.showError(error);
        });
    }
    return true;
  };
  return (action: Action): boolean => {
    const taken = run(action);
    if (prepared.size || keys.size) queueMicrotask(leftBehind);
    return taken;
  };
}

function focusComposer() {
  if (typeof requestAnimationFrame !== "function" || window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('main[data-look="chat"] textarea')?.focus()));
}
