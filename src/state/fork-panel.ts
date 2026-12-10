import { api } from "./api";
import { threadPagesNewestFirst, type ThreadPagesLoaded } from "./message-history";
import { optimisticMessageId, optimisticUserMessage } from "./optimistic-send";
import { focusChatComposer, openBesideOutcome } from "./open-beside";
import type { Action, AppState, BotAnnouncement, Group, Message } from "./store";

export interface ForkPanelState {
  kind: "bot" | "group";
  ownerId: string;
  threadId: string;
  messages: Message[];
  activeLeafId: string | null;
  loading: boolean;
  loadId: string;
  loadFailed: boolean;
  /** Shown, while older pages of its history are still on their way. */
  olderPending?: boolean;
  /** Live patches to rows not shown yet, by row id: each goes in with the page that brings its row. */
  heldPatches?: Record<string, Message>;
  focusComposer?: boolean;
  /** An existing conversation opened beside the chat, rather than a fork. */
  beside?: boolean;
}

export type ForkPanelAction =
  | { type: "forkMessage"; kind: "bot" | "group"; ownerId: string; threadId: string; messageId?: string; branchLeafId?: string; onSuccess?: () => void; onError?: (message: string) => void }
  | { type: "openForkPanel"; kind: "bot" | "group"; ownerId: string; threadId: string; loadId?: string; focusComposer?: boolean; beside?: boolean }
  | { type: "forkPanelLoaded"; threadId: string; loadId: string; messages: Message[]; activeLeafId: string | null; olderPending?: boolean }
  | { type: "forkPanelLoadFailed"; threadId: string; loadId: string }
  | { type: "forkPanelMessage"; threadId: string; message: Message; patch?: true }
  | { type: "forkPanelActive"; threadId: string; activeLeafId: string }
  | { type: "closeForkPanel" };

function isFailedSamePanel(panel: ForkPanelState | null, action: Extract<ForkPanelAction, { type: "openForkPanel" }>): boolean {
  return Boolean(panel?.loadFailed && panel.kind === action.kind && panel.ownerId === action.ownerId && panel.threadId === action.threadId);
}

export function reduceForkPanel(state: AppState, action: ForkPanelAction): AppState {
  switch (action.type) {
    case "forkMessage": return state;
    case "openForkPanel": {
      if (action.beside) {
        const outcome = openBesideOutcome(state, action.ownerId, action.threadId);
        if (outcome === "in-chat" || (outcome === "already-beside" && !isFailedSamePanel(state.forkPanel, action))) return state;
      }
      return { ...state, settingsOpen: false, computerOpen: false, inspectorOpen: false, activityOpen: false,
        forkPanel: { kind: action.kind, ownerId: action.ownerId, threadId: action.threadId, messages: [], activeLeafId: null,
          loading: true, loadId: action.loadId ?? "", loadFailed: false, focusComposer: action.focusComposer, beside: action.beside } };
    }
    case "forkPanelLoaded": {
      const panel = state.forkPanel;
      if (panel?.threadId !== action.threadId || panel.loadId !== action.loadId) return state;
      const live = new Map(panel.messages.map((message) => [message.id, message]));
      const loaded = new Set(action.messages.map((message) => message.id));
      const held = panel.heldPatches ?? {};
      const messages = [...action.messages.map((message) => live.get(message.id) ?? held[message.id] ?? message),
        ...panel.messages.filter((message) => !loaded.has(message.id))];
      // Once no older page is coming, a patch whose row never came in is let go.
      const heldPatches = action.olderPending
        ? Object.fromEntries(Object.entries(held).filter(([id]) => !loaded.has(id))) : undefined;
      return { ...state, forkPanel: { ...panel, messages, activeLeafId: panel.activeLeafId ?? action.activeLeafId,
        loading: false, loadFailed: false, olderPending: action.olderPending, heldPatches } };
    }
    case "forkPanelLoadFailed":
      return state.forkPanel?.threadId === action.threadId && state.forkPanel.loadId === action.loadId
        ? { ...state, forkPanel: { ...state.forkPanel, loading: false, loadFailed: true, heldPatches: undefined } } : state;
    case "forkPanelMessage": {
      const panel = state.forkPanel;
      if (panel?.threadId !== action.threadId) return state;
      const optimisticId = action.message.sendId ? optimisticMessageId(action.message.sendId) : null;
      const replacedOptimistic = optimisticId && panel.messages.some((message) => message.id === optimisticId);
      const existing = panel.messages.some((message) => message.id === action.message.id);
      if (action.patch && !existing && !replacedOptimistic) {
        // A patch to a row not shown yet waits outside the shown rows, for the page that brings the row in.
        if (!panel.loading && !panel.olderPending) return state;
        return { ...state, forkPanel: { ...panel, heldPatches: { ...panel.heldPatches, [action.message.id]: action.message } } };
      }
      const messages = existing || replacedOptimistic
        ? panel.messages.map((message) => message.id === action.message.id || message.id === optimisticId ? action.message : message)
        : [...panel.messages, action.message];
      const activeLeafId = replacedOptimistic && panel.activeLeafId === optimisticId ? action.message.id
        : !action.patch && !panel.loading && !existing && (action.message.parentId ?? null) === panel.activeLeafId
          ? action.message.id : panel.activeLeafId;
      return { ...state, forkPanel: { ...panel, messages, activeLeafId } };
    }
    case "forkPanelActive":
      return state.forkPanel?.threadId === action.threadId
        ? { ...state, forkPanel: { ...state.forkPanel, activeLeafId: action.activeLeafId } } : state;
    case "closeForkPanel":
      return state.forkPanel ? { ...state, forkPanel: null } : state;
  }
}

type ForkSend = Extract<Action, { type: "send" | "sendGroup" }>;
export function addForkOptimistic(state: AppState, action: ForkSend): AppState {
  const panel = state.forkPanel;
  const kind = action.type === "send" ? "bot" : "group";
  const ownerId = action.type === "send" ? action.botId : action.groupId;
  const selectedThreadId = action.type === "send"
    ? state.bots.find((bot) => bot.id === ownerId)?.threadId
    : state.groups.find((group) => group.id === ownerId)?.threadId;
  if (!panel || panel.kind !== kind || panel.ownerId !== ownerId || !action.sendId ||
    (action.threadId ?? selectedThreadId) !== panel.threadId || panel.messages.some((message) => message.sendId === action.sendId)) return state;
  const message = optimisticUserMessage(action.text, action.sendId, action.replyToId, panel.activeLeafId,
    action.type === "sendGroup" ? action.mode ?? "chat" : undefined);
  return { ...state, forkPanel: { ...panel, messages: [...panel.messages, message], activeLeafId: message.id } };
}

export function removeForkOptimistic(state: AppState, action: Extract<Action, { type: "optimisticMessageRemoved" }>): AppState {
  const panel = state.forkPanel;
  const optimisticId = optimisticMessageId(action.sendId);
  if (panel?.threadId !== action.threadId || !panel.messages.some((message) => message.id === optimisticId)) return state;
  const optimistic = panel.messages.find((message) => message.id === optimisticId)!;
  return { ...state, forkPanel: { ...panel,
    messages: panel.messages.filter((message) => message.id !== optimisticId),
    activeLeafId: panel.activeLeafId === optimisticId
      ? action.restoreLeafId ?? optimistic.parentId ?? null : panel.activeLeafId } };
}

type ForkEffect = Extract<Action, { type: "forkMessage" | "openForkPanel" }>;
export function runForkEffect(action: ForkEffect, dispatch: (action: Action) => void,
  rawDispatch: (action: Action) => void, showError: (error: unknown) => void, state: AppState): void {
  if (action.type === "forkMessage") {
    const owner = action.kind === "bot" ? "bots" : "groups";
    const latest = action.messageId === undefined;
    // The visible branch may still be waiting for its separate active-branch request.
    const body = latest ? { latest: true, branchLeafId: action.branchLeafId } : { messageId: action.messageId };
    void api<{ bot?: BotAnnouncement; group?: Partial<Group> & { id: string }; task: { threadId: string } }>(
      `/api/${owner}/${action.ownerId}/tasks/${action.threadId}/forks`,
      { method: "POST", body: JSON.stringify(body) },
    ).then((result) => {
      if (result.bot) dispatch({ type: "botPatched", bot: result.bot });
      if (result.group) dispatch({ type: "groupPatched", group: result.group });
      dispatch({ type: "openForkPanel", kind: action.kind, ownerId: action.ownerId, threadId: result.task.threadId, focusComposer: latest });
      action.onSuccess?.();
    }).catch((error) => {
      if (action.onError) action.onError(error instanceof Error ? error.message : String(error));
      else showError(error);
    });
    return;
  }
  if (action.beside) {
    // The conversation asked for is already on screen: the cursor goes to it rather than a second copy beside it. The
    // state here may already hold the panel this action has just installed, which carries its load; a panel that was
    // open before it carries another one, and is the conversation to put the cursor in.
    const panel = state.forkPanel;
    const installed = Boolean(action.loadId) && panel?.kind === action.kind && panel.ownerId === action.ownerId
      && panel.threadId === action.threadId && panel.loadId === action.loadId;
    const outcome = openBesideOutcome(state, action.ownerId, action.threadId);
    if (outcome === "in-chat" || (outcome === "already-beside" && !installed && !isFailedSamePanel(panel, action))) {
      focusChatComposer(outcome === "already-beside");
      return;
    }
  }
  const owner = action.kind === "bot" ? "bots" : "groups";
  void api(`/api/${owner}/${action.ownerId}/read`, { method: "POST", body: JSON.stringify({ threadId: action.threadId }) }).catch(() => {});
  void loadForkPanel(action.threadId, action.loadId ?? "", rawDispatch, showError);
}

export const FORK_PANEL_PAGES_PER_UPDATE = 25;

/** The conversation beside the chat stays there while the chat moves to another of the same bot's conversations; moving
 * the chat onto the one beside it closes it, which would else show one conversation twice. A fork's panel closes as ever. */
export function besideAfterSwitch(state: AppState, botId: string, threadId: string): ForkPanelState | null {
  const panel = state.forkPanel;
  return panel?.beside === true && panel.kind === "bot" && panel.ownerId === botId && panel.threadId !== threadId ? panel : null;
}

export function forkPanelAfterSwitchFailed(state: AppState, botId: string, threadId: string): ForkPanelState | null {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const panel = state.forkPanel;
  if (!bot || bot.switchingTo !== threadId) return panel;
  return panel?.beside === true && panel.kind === "bot" && panel.ownerId === botId && panel.threadId === bot.threadId ? null : panel;
}

export function focusComposerAfterSwitchFailed(before: AppState, after: AppState): void {
  if (before.forkPanel && !after.forkPanel) focusChatComposer();
}

let panelLoads = 0;

export async function loadForkPanel(threadId: string, loadId: string, rawDispatch: (action: Action) => void,
  showError: (error: unknown) => void): Promise<void> {
  const load = ++panelLoads;
  let pages = 0;
  let latest: ThreadPagesLoaded | null = null;
  const show = ({ messages, activeLeafId }: ThreadPagesLoaded, olderPending: boolean) =>
    rawDispatch({ type: "forkPanelLoaded", threadId, loadId, messages, activeLeafId, olderPending });
  try {
    for await (const loaded of threadPagesNewestFirst(threadId)) {
      if (load !== panelLoads) return;
      pages += 1;
      latest = loaded;
      if (pages === 1 || !loaded.hasMore || pages % FORK_PANEL_PAGES_PER_UPDATE === 0) show(loaded, loaded.hasMore);
    }
  } catch (error) {
    if (load !== panelLoads) return;
    // What did load is shown, and no older page is coming any more.
    if (latest) show(latest, false);
    else rawDispatch({ type: "forkPanelLoadFailed", threadId, loadId });
    showError(error);
  }
}
