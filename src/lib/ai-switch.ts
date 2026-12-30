// "Switch AI" on the first-reply rescue, as one scoped intent: { bot, thread, turn } and the picker it opens (the bot
// panel's in Simple mode, the chat header's in Advanced). Only that picker takes it. While it holds the intent it opens
// even though the turn runs, and nothing happens to the turn until the person picks another AI: then that exact turn
// is stopped, and once the chat has gone idle the new AI is set (wherever the person is by then). The same message is
// sent again on it only while the row is still on screen, the message is still the conversation's last word from the
// person, no other turn has run since, and a resend would carry all of it; otherwise Retry stays theirs to press.
// A room has no picker of its own and opening the bot's panel leaves it, so there the row picks in place
// (switchRoomAi). A room runs on the bot's own model: that is what changes. The server is asked first whether it would
// take the new AI, so a refusal stops nothing. The message goes again to that bot and to whoever was still waiting
// behind it, @-tagged when someone else in the room would answer it a second time.
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { saveOrChatAlone } from "@/lib/chat-alone";
import { askResetBridge } from "@/lib/desktop";
import { t } from "@/lib/i18n";
import { roomThreadWorking } from "@/lib/room-threads";
import { api } from "@/state/api";
import { currentTaskBot, type Action, type Bot, type Group, type Message } from "@/state/store";
import { approvalModeFor } from "../../shared/approval-mode";
import { resolveMentions } from "../../shared/room-mentions";
import { turnStartCount } from "./stop-turn";

/** How long the chat must stay idle before the switch lands: a queued message starts its turn right after the stop. */
export const AI_SWITCH_SETTLE_MS = 500;

export interface AiSwitchIntent {
  botId: string;
  threadId: string;
  turnId: string;
  /** The person's message the turn answers: what is sent again on the new AI. */
  requestMessageId?: string;
  place: "panel" | "header";
}

/** The turn a pick stops. `room`: the room it runs in, and the bots to send the message to again. */
type SwitchedTurn = Omit<AiSwitchIntent, "place"> & { room?: { groupId: string; askIds: string[] } };

type SetModel = Extract<Action, { type: "setModel" }>;
/** `opened`: its picker has opened for it once; a picker that mounts again does not open again. */
type Held = AiSwitchIntent & { nonce: number; opened: boolean };
/** A pick waiting for its turn to end: `stopped` is null until the Stop is answered, false when the turn was over.
 * `starts`: how many turns this client had seen start in the thread when the pick was made. `refused`: how many
 * times the server said the chat was working when the switch landed (a turn began just before it). */
type Pending = { intent: SwitchedTurn; action: SetModel; stopped: boolean | null; starts: number; refused: number; version?: number };

/** After this many refusals the switch gives up and says why. */
const MAX_REFUSALS = 8;

let intent: Held | null = null;
/** One pick per conversation: a pick in another chat never replaces this one. Replaced, never mutated, on change. */
let pending: ReadonlyMap<string, Pending> = new Map();
let version = 0;
const pendingKey = (held: { botId: string; threadId: string }) => `${held.botId}\n${held.threadId}`;
const setPending = (key: string, next: Pending | null) => {
  const map = new Map(pending);
  if (next) map.set(key, { ...next, version: ++version });
  else map.delete(key);
  pending = map;
  notify();
};
let nonce = 0;
const rowsOnScreen = new Set<string>();
const watchers = new Set<() => void>();
const notify = () => { for (const watch of Array.from(watchers)) watch(); };
const subscribe = (watch: () => void) => {
  watchers.add(watch);
  return () => { watchers.delete(watch); };
};
const rowKey = (match: { threadId: string; turnId: string }) => `${match.threadId}\n${match.turnId}`;

/** A pick already made keeps going: a new intent only replaces the one waiting for a pick. */
export function requestAiSwitch(next: AiSwitchIntent): void {
  intent = { ...next, nonce: ++nonce, opened: false };
  notify();
}

/** The row's turn is no longer the one running, or the row is gone: its picker goes back to waiting for whatever
 * runs. A pick already made keeps going. */
export function releaseAiSwitchIntent(match: { threadId: string; turnId: string }): void {
  if (!intent || intent.threadId !== match.threadId || intent.turnId !== match.turnId) return;
  intent = null;
  notify();
}

/** Tests only: no intent, no pick, no rows. */
export function resetAiSwitch(): void {
  intent = null;
  pending = new Map();
  rowsOnScreen.clear();
  notify();
}

const sameAi = (a: SetModel["selection"], b: SetModel["selection"]) => a.instanceId === b.instanceId && a.model === b.model;

function beginSwitch(held: SwitchedTurn, action: SetModel, showError: (message: string) => void): void {
  intent = null;
  const key = pendingKey(held);
  const starts = turnStartCount(held.threadId);
  setPending(key, { intent: held, action, stopped: null, starts, refused: 0 });
  const mine = () => pending.get(key)?.intent === held;
  // The Stop names the row's turn: if another turn runs by now, the server stops nothing.
  api(held.room ? `/api/groups/${held.room.groupId}/interrupt` : `/api/bots/${held.botId}/interrupt`, { method: "POST", body: JSON.stringify({ threadId: held.threadId, turnId: held.turnId }) })
    .then((result: { outcome?: unknown } | null) => {
      if (mine()) setPending(key, { intent: held, action, stopped: result?.outcome !== "already-stopped", starts, refused: 0 });
    })
    .catch((error: unknown) => {
      if (mine()) setPending(key, null);
      showError(error instanceof Error ? error.message : String(error));
    });
}

/** The rescue row's own pick in a room, for the bot that stayed quiet. The turn is stopped only once the server says it
 * would take the new AI after that. */
export function switchRoomAi(turn: Required<SwitchedTurn>, bot: Bot, selection: SetModel["selection"], showError: (message: string) => void): void {
  if (sameAi(bot.modelSelection, selection)) return;
  const action: SetModel = { type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: true, selection };
  patchModel(action, { checkBeforeStopping: turn.threadId }).then(() => beginSwitch(turn, action, showError), (error: unknown) => {
    const { errorKey } = (error as { body?: { errorKey?: unknown } }).body ?? {};
    const elsewhere = errorKey === "serverError.model.botBusy";
    showError(elsewhere ? t("room.memberWorkingElsewhere", { name: bot.name }) : error instanceof Error ? error.message : String(error));
  });
}

/** The conversation a "Switch AI" asked the bot panel's picker to switch, while that intent waits for a pick. */
export function useAiSwitchPanelThread(botId: string): string | undefined {
  const current = useSyncExternalStore(subscribe, () => intent, () => intent);
  return current?.botId === botId && current.place === "panel" ? current.threadId : undefined;
}

/** For a model picker: the bot and dispatch it should use. Holding the intent, it opens once, opens while the turn
 * runs, and hands a pick of another AI to the switch instead of the store. */
export function useAiSwitch(input: {
  bot: Bot;
  threadId: string | undefined;
  contained: boolean;
  dispatch: (action: Action) => void;
  setOpen: (open: boolean) => void;
}): { bot: Bot; dispatch: (action: Action) => void } {
  const { bot, threadId, contained, dispatch, setOpen } = input;
  const current = useSyncExternalStore(subscribe, () => intent, () => null);
  const mine = current && current.botId === bot.id && current.threadId === threadId
    && current.place === (contained ? "panel" : "header") ? current : null;
  useEffect(() => {
    if (!mine || mine.opened) return;
    mine.opened = true;
    setOpen(true);
  }, [mine, setOpen]);
  return useMemo(() => {
    if (!mine) return { bot, dispatch };
    const busy = Boolean(bot.busy);
    return {
      bot: busy ? { ...bot, busy: false } : bot,
      dispatch: (action: Action) => {
        const ours = action.type === "setModel" && action.botId === mine.botId && (action.threadId ?? bot.threadId) === mine.threadId;
        const switching = ours && !sameAi(action.selection, bot.modelSelection);
        // Leaving Custom needs the desktop bridge (a paired desktop has none): the host would refuse it after the Stop.
        if (switching && busy && leavesCustomWithoutBridge(action, bot)) dispatch({ type: "error", message: t("model.customSwitchOnHost") });
        else if (switching && busy) beginSwitch(mine, action, (message) => dispatch({ type: "error", message }));
        // The same AI mid-turn (a thinking level, say): the server refuses any change until the turn ends.
        else if (ours && busy) return;
        else dispatch(action);
        // The turn ended before the pick: an ordinary switch, and the picker is ordinary again.
        if (switching && !busy) releaseAiSwitchIntent(mine);
      },
    };
  }, [mine, bot, dispatch]);
}

/** For the rescue row: says it is on screen (what a resend needs), and gives up the intent once its turn is no longer
 * the one running or the row goes. */
export function useAiSwitchRow(input: { threadId: string; turnId: string; live: boolean }): void {
  const { threadId, turnId, live } = input;
  useEffect(() => {
    const key = rowKey({ threadId, turnId });
    rowsOnScreen.add(key);
    return () => {
      rowsOnScreen.delete(key);
      releaseAiSwitchIntent({ threadId, turnId });
    };
  }, [threadId, turnId]);
  useEffect(() => {
    if (!live) releaseAiSwitchIntent({ threadId, turnId });
  }, [live, threadId, turnId]);
}

/** `sidePanel`: a room's thread opened beside its feed, which holds that thread's messages. */
type Chats = { bots: readonly Bot[]; groups: readonly Group[]; sidePanel: Transcript | null };
type Transcript = Pick<Bot | Group, "threadId" | "messages">;
const botOf = ({ bots }: Chats, { botId }: SwitchedTurn) => bots.find((candidate) => candidate.id === botId);
const roomOf = ({ groups }: Chats, { room }: SwitchedTurn) => groups.find((candidate) => candidate.id === room?.groupId);

const chatOf = (chats: Chats, turn: SwitchedTurn): Transcript | undefined =>
  !turn.room ? botOf(chats, turn) : chats.sidePanel?.threadId === turn.threadId ? chats.sidePanel : roomOf(chats, turn);

const threadBusy = (chats: Chats, { intent: held }: Pending) => {
  const { threadId } = held;
  if (held.room) {
    const room = roomOf(chats, held);
    return Boolean(room && roomThreadWorking(room, threadId));
  }
  const bot = botOf(chats, held);
  const task = bot?.tasks?.find((candidate) => candidate.threadId === threadId);
  return task ? Boolean(task.busy) : Boolean(bot && bot.threadId === threadId && bot.busy);
};

/** What is sent again, or nothing. In a room the person who picked may have gone to another chat meanwhile: a room has
 * no Retry, so its message still goes. */
function resendable(waiting: Pending, chat: Transcript | undefined): Message | undefined {
  const { threadId, turnId, requestMessageId, room } = waiting.intent;
  if (!waiting.stopped || turnStartCount(threadId) !== waiting.starts) return undefined;
  if (!room && !rowsOnScreen.has(rowKey({ threadId, turnId }))) return undefined;
  return wholeRequest(chat, threadId, requestMessageId);
}

/** The person's message, while it is still their last word in the conversation and all of it rides in its words (images
 * and files do, as tags). */
export function wholeRequest(chat: Transcript | null | undefined, threadId: string, requestMessageId: string | undefined): Message | undefined {
  if (!requestMessageId || !chat || chat.threadId !== threadId) return undefined;
  const last = chat.messages.findLast((message) => message.role === "user");
  if (!last || last.id !== requestMessageId || last.kind !== "text" || !last.text?.trim()) return undefined;
  // The wire carries a data-context row on the message even where this client's type leaves it out.
  const { dataContext } = last as Message & { dataContext?: unknown };
  const carried = !last.attachments?.length && !last.pointed?.length && !dataContext && !last.fromApp && last.via !== "call";
  return carried ? last : undefined;
}

function resend(chats: Chats, turn: SwitchedTurn, { id, text = "", replyToId }: Message): Action {
  const { botId, threadId, room } = turn;
  if (!room) return { type: "editMessage", botId, threadId, messageId: id, text };
  const members = (roomOf(chats, turn)?.memberIds ?? []).flatMap((memberId) => chats.bots.find((bot) => bot.id === memberId) ?? []);
  const asked = members.filter((bot) => room.askIds.includes(bot.id));
  const omit = new Set<number>();
  const tagged = resolveMentions(text, members, room.askIds, (at, targets) => {
    if (!targets.some((target) => room.askIds.includes(target.id))) omit.add(at);
  }).bots;
  const message = omit.size ? text.replace(/@/g, (mark, at) => omit.has(at) ? "" : mark) : text;
  const tags = asked.length === members.length ? [] : asked.filter((bot) => !tagged.includes(bot)).map((bot) => `@${bot.name} `);
  return { type: "sendGroup", groupId: room.groupId, threadId, text: `${tags.join("")}${message}`, mentions: room.askIds, ...(replyToId ? { replyToId } : {}) };
}

/** A switch that resets Custom approval to Ask, from a client without the trusted desktop bridge: the server refuses it. */
export function leavesCustomWithoutBridge(action: SetModel, bot: Bot): boolean {
  if (!action.resetApprovalToAsk || askResetBridge()) return false;
  const targets = action.updateBotDefault ? [currentTaskBot(bot, action.threadId), bot] : [currentTaskBot(bot, action.threadId)];
  return targets.some((target) => approvalModeFor(target) === "custom");
}

/** Saves the new AI on the conversation the way the store does, so the keeper hears whether the server took it; a pick
 * for the bot's model too that is refused that is saved on the conversation alone (chat-alone.ts), and `kept` says so. */
async function saveSwitch(action: SetModel): Promise<{ saved: unknown; kept?: Action }> {
  let kept: Action | undefined;
  const saved = await saveOrChatAlone(action, saveOnce, (notice) => { kept = notice; });
  return { saved, kept };
}

async function saveOnce(action: Omit<SetModel, "orChatAlone">): Promise<unknown> {
  const threadId = action.threadId!;
  const { selection: modelSelection, updateBotDefault, resetApprovalToAsk } = action;
  const askBridge = resetApprovalToAsk ? askResetBridge() : undefined;
  if (askBridge) {
    return askBridge.setMode(action.botId, "ask", { threadId, modelSelection, updateBotDefault: Boolean(updateBotDefault) });
  }
  return (await patchModel(action))?.bot;
}

function patchModel({ botId, threadId, selection: modelSelection, updateBotDefault, resetApprovalToAsk }: Omit<SetModel, "orChatAlone">, extra?: { checkBeforeStopping: string }): Promise<{ bot?: unknown } | null> {
  const body = { modelSelection, ...(updateBotDefault ? { updateBotDefault: true } : {}), ...(resetApprovalToAsk ? { resetApprovalToAsk: true } : {}), ...extra };
  return api(`/api/bots/${botId}/tasks/${threadId}`, { method: "PATCH", body: JSON.stringify(body) });
}

/** The server refuses a model change while the conversation works: a turn began just before the switch landed. */
const refusedAsWorking = (error: unknown) =>
  (error as { status?: unknown } | null)?.status === 409 && /\b(?:working|running)\b/i.test(error instanceof Error ? error.message : "");

/** For the app shell, always mounted: once a stopped turn's chat has stayed idle, sets the new AI, and sends the same
 * message again when it still can. A refusal because a turn began just before keeps the switch for the next idle. */
export function useAiSwitchKeeper(input: Chats & { dispatch: (action: Action) => void }): void {
  const waiting = useSyncExternalStore(subscribe, () => pending, () => pending);
  const latest = useRef(input);
  latest.current = input;
  // Only what decides the wait: each pick, its Stop's answer and its refusals, and whether its chat works.
  const ready = Array.from(waiting, ([key, entry]) => ({ key, entry, busy: threadBusy(input, entry) }))
    .filter(({ entry, busy }) => entry.stopped !== null && !busy);
  const signature = ready.map(({ key, entry }) => `${key}\t${entry.version}`).join("\n");
  // One wait per pick, kept across renders: a pick landing or a new one elsewhere never restarts another's wait.
  const timers = useRef(new Map<string, { version: number | undefined; timer: ReturnType<typeof setTimeout> }>());
  useEffect(() => {
    const land = (key: string, entry: Pending) => {
      if (pending.get(key) !== entry) return;
      if (threadBusy(latest.current, entry)) return;
      const again = resendable(entry, chatOf(latest.current, entry.intent));
      void saveSwitch(entry.action).then(({ saved, kept }) => {
        if (pending.get(key) !== entry) return;
        setPending(key, null);
        if (saved) latest.current.dispatch({ type: "botPatched", bot: saved as never });
        if (kept) latest.current.dispatch(kept);
        const current = entry.intent.room ? resendable(entry, chatOf(latest.current, entry.intent)) : again;
        if (again && current && current.text === again.text && !threadBusy(latest.current, entry)) {
          latest.current.dispatch(resend(latest.current, entry.intent, current));
        }
      }, (error: unknown) => {
        if (pending.get(key) !== entry) return;
        if (!entry.intent.room && refusedAsWorking(error) && entry.refused + 1 < MAX_REFUSALS) {
          setPending(key, { ...entry, refused: entry.refused + 1 });
          return;
        }
        setPending(key, null);
        latest.current.dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
        // Something took the bot after the check: the room's message goes again on the AI it had, never dropped.
        if (entry.intent.room && again) latest.current.dispatch(resend(latest.current, entry.intent, again));
      });
    };
    const keep = new Set<string>();
    for (const { key, entry } of ready) {
      keep.add(key);
      const held = timers.current.get(key);
      if (held?.version === entry.version) continue;
      if (held) clearTimeout(held.timer);
      timers.current.set(key, { version: entry.version, timer: setTimeout(() => { timers.current.delete(key); land(key, entry); }, AI_SWITCH_SETTLE_MS) });
    }
    for (const [key, held] of timers.current) {
      if (keep.has(key)) continue;
      clearTimeout(held.timer);
      timers.current.delete(key);
    }
    // `ready` is read through `signature`: a new bot object (another conversation streaming) must not restart a wait.
  }, [signature]);
  useEffect(() => () => {
    for (const held of timers.current.values()) clearTimeout(held.timer);
    timers.current.clear();
  }, []);
}
