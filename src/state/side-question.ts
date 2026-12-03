// The /btw side conversation beside one chat: shown above its composer, never added to its transcript. One at a time;
// asking beside another chat ends the one before.
import { useSyncExternalStore } from "react";
import type { SideQuestionAnswer, SideTurn } from "../../shared/side-question";
import { api } from "./api";
import type { Action, BotAnnouncement } from "./store";

export interface SideQuestionTarget {
  botId: string;
  threadId: string;
}

export interface SideQuestionState extends SideQuestionTarget {
  /** This drawer's conversation: a new one after closing, or beside another chat. */
  session: number;
  sideId?: string;
  turns: SideTurn[];
  status: "idle" | "asking" | "forking";
  /** What failed, and the question to ask again when it was an ask. */
  error?: { message: string; retry?: string };
  /** Bumped when the drawer's field should take focus. */
  focus: number;
}

let current: SideQuestionState | null = null;
let sessions = 0;
/** The answer being fetched: closing the drawer or moving to another chat stops it, so nobody pays for an answer no one reads. */
let asked: AbortController | null = null;
const stopAsking = () => {
  asked?.abort();
  asked = null;
};
const listeners = new Set<() => void>();
const set = (next: SideQuestionState | null) => {
  current = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const get = () => current;

export const currentSideQuestion = get;
export const useSideQuestion = (): SideQuestionState | null => useSyncExternalStore(subscribe, get, get);
export const sideQuestionFor = (state: SideQuestionState | null, target: SideQuestionTarget | undefined): state is SideQuestionState =>
  Boolean(state && target && state.botId === target.botId && state.threadId === target.threadId);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function forget(state: SideQuestionState) {
  stopAsking();
  if (!state.sideId) return;
  void api(`/api/side-question/${state.sideId}`, { method: "DELETE", body: JSON.stringify({ botId: state.botId, threadId: state.threadId }) }).catch(() => {});
}

/** Opens the drawer beside this chat, with its field focused, keeping a conversation already there. */
export function openSideQuestion(target: SideQuestionTarget): void {
  const state = get();
  if (sideQuestionFor(state, target)) return set({ ...state, focus: state.focus + 1 });
  if (state) forget(state);
  set({ ...target, session: ++sessions, turns: [], status: "idle", focus: 1 });
}

export async function askSideQuestion(target: SideQuestionTarget, question: string): Promise<void> {
  const text = question.trim();
  const before = get();
  if (!text || (sideQuestionFor(before, target) && before.status !== "idle")) return;
  if (before && !sideQuestionFor(before, target)) forget(before);
  const kept = sideQuestionFor(before, target) ? before : null;
  // A question that failed and was not asked again is replaced by the new one, so the drawer shows what the server kept.
  const failed = kept?.error?.retry !== undefined && kept.turns.at(-1)?.role === "user";
  const retrying = failed && kept?.error?.retry === text;
  const asking: SideQuestionState = {
    ...target, session: kept?.session ?? ++sessions, sideId: kept?.sideId, focus: kept?.focus ?? 0, status: "asking", error: undefined,
    turns: retrying ? kept!.turns : [...(failed ? kept!.turns.slice(0, -1) : kept?.turns ?? []), { role: "user", text }],
  };
  set(asking);
  const controller = new AbortController();
  asked = controller;
  try {
    const answer = await api<SideQuestionAnswer>("/api/side-question", {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({ ...target, text, ...(asking.sideId ? { sideId: asking.sideId } : {}) }),
    });
    const now = get();
    if (now?.session !== asking.session) {
      if (!asking.sideId) forget({ ...asking, sideId: answer.sideId });
      return;
    }
    set({ ...now, sideId: answer.sideId, status: "idle", turns: [...now.turns, { role: "bot", text: answer.text }] });
  } catch (error) {
    const now = get();
    if (!controller.signal.aborted && now?.session === asking.session) set({ ...now, status: "idle", error: { message: errorText(error), retry: text } });
  } finally {
    if (asked === controller) asked = null;
  }
}

/** Closes the drawer; what was said there is gone. */
export function dismissSideQuestion(): void {
  const state = get();
  if (!state) return;
  forget(state);
  set(null);
}

/** Keeps the side conversation as a fork of the chat, opened beside it. */
export async function forkSideQuestion(dispatch: (action: Action) => void): Promise<void> {
  const state = get();
  if (!state?.sideId || state.status !== "idle") return;
  set({ ...state, status: "forking", error: undefined });
  try {
    const result = await api<{ bot?: BotAnnouncement; task: { threadId: string } }>(
      `/api/bots/${state.botId}/tasks/${state.threadId}/forks`,
      { method: "POST", body: JSON.stringify({ side: state.sideId }) },
    );
    if (get()?.session === state.session) set(null);
    if (result.bot) dispatch({ type: "botPatched", bot: result.bot });
    dispatch({ type: "openForkPanel", kind: "bot", ownerId: state.botId, threadId: result.task.threadId, focusComposer: true });
  } catch (error) {
    const now = get();
    // A failed follow-up stays retryable after a refused conversion.
    if (now?.session === state.session) set({ ...now, status: "idle", error: { message: errorText(error), ...(state.error?.retry !== undefined ? { retry: state.error.retry } : {}) } });
  }
}

/** Tests start from no side conversation. */
export function resetSideQuestion(): void {
  stopAsking();
  set(null);
}
