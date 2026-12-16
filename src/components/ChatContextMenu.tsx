import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { MessageSquare } from "lucide-react";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { groupDisplayName } from "@/lib/group-name";
import { isPlaceId } from "@/lib/place-chat";
import { localizedTaskTitle } from "@/lib/task-title";
import { appendDraftAttachments, changeDraftAttachmentPending } from "@/lib/drafts";
import { composerSlashTrigger, type ComposerSlashCommand } from "@/lib/composer-commands";
import type { Attachment } from "@/lib/composer-attachments";
import {
  CHAT_CONTEXT_PAGE, ChatContextEmpty, chatContextAttachment, chatContextChoices, chatContextSources, chatContextTrigger,
  type ChatContextMessage, type ChatContextSource,
} from "@/lib/chat-context";
import { api, visibleMessages, type Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useMenuMotion } from "./MenuMotion";

const NONE: ChatContextSource[] = [];
const LOAD_TIMEOUT_MS = 15_000;
const loading = new Set<string>();
const sameSources = (a: ChatContextSource[], b: ChatContextSource[]) =>
  a.length === b.length && a.every((one, index) => one.threadId === b[index]!.threadId && one.title === b[index]!.title && one.activeAt === b[index]!.activeAt && one.ownerName === b[index]!.ownerName);

export async function loadChatContext(source: ChatContextSource) {
  const page = await api<{ messages?: Message[]; activeLeafId?: string | null; hasMore?: boolean }>(
    `/api/threads/${encodeURIComponent(source.threadId)}/messages?limit=${CHAT_CONTEXT_PAGE}`,
    { timeoutMs: LOAD_TIMEOUT_MS },
  );
  // api() gives {} for a body that is not JSON: that is a failed read, not an empty chat.
  if (!Array.isArray(page.messages)) throw new Error("chat page has no messages list");
  const leafId = page.activeLeafId ?? undefined;
  // Without its leaf, visibleMessages falls back to every row, which can be another branch: fail instead.
  if (leafId && !page.messages.some((message) => message.id === leafId)) throw new Error("chat page leaves out the active branch");
  const messages: ChatContextMessage[] = visibleMessages({ messages: page.messages, activeLeafId: leafId });
  return chatContextAttachment(source, messages, page.hasMore === true);
}

export function useChatContextPick({ text, caret, threadId, draftId, enabled, attachments, editText, setCaret, inputRef }: {
  text: string;
  caret: number;
  threadId: string;
  draftId: string;
  enabled: boolean;
  attachments: readonly Attachment[];
  editText: (next: string) => void;
  setCaret: (caret: number) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const dispatch = useStoreDispatch();
  const trigger = enabled ? chatContextTrigger(text, caret) : null;
  const wanted = Boolean(trigger) || (enabled && Boolean(composerSlashTrigger(text, caret)));
  const sources = useStoreSelector(
    (state) => wanted
      ? chatContextSources(state.bots, state.groups.map((room) => ({ ...room, name: groupDisplayName(room) })), threadId, isPlaceId)
      : NONE,
    sameSources,
  );
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(0);
  const listId = useId();
  const open = Boolean(trigger) && trigger!.start !== dismissedAt;
  const choices = useMemo(() => (open ? chatContextChoices(sources, trigger!.query) : NONE), [open, sources, trigger?.query]);
  useEffect(() => setHighlight(0), [trigger?.start, trigger?.query]);
  useEffect(() => setHighlight((current) => Math.min(current, Math.max(choices.length - 1, 0))), [choices.length]);
  useEffect(() => { if (!trigger) setDismissedAt(null); }, [Boolean(trigger)]);

  const offered = sources.length > 0, locale = activeLocale();
  const command = useMemo((): ComposerSlashCommand | null => offered
    ? { kind: "command", id: "chat", label: "/chat", description: t("composer.command.chatDesc") }
    : null, [offered, locale]);

  const pick = (source: ChatContextSource | undefined) => {
    if (!trigger || !source) return;
    const next = text.slice(0, trigger.start) + text.slice(trigger.end);
    editText(next);
    setCaret(trigger.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(trigger.start, trigger.start);
    });
    const key = `${draftId}\n${source.threadId}`;
    if (loading.has(key) || attachments.some((attachment) => attachment.kind === "paste" && attachment.chat?.threadId === source.threadId)) return;
    loading.add(key);
    changeDraftAttachmentPending(draftId, true);
    void loadChatContext(source)
      .then((attachment) => appendDraftAttachments(draftId, [attachment]))
      .catch((error: unknown) => dispatch({ type: "error", message: t(error instanceof ChatContextEmpty
        ? error.hasMore ? "composer.chatContext.noRecentText" : "composer.chatContext.empty"
        : "composer.chatContext.failed") }))
      .finally(() => {
        loading.delete(key);
        changeDraftAttachmentPending(draftId, false);
      });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedAt(trigger!.start);
      return true;
    }
    if (!choices.length) {
      if (event.key !== "Enter" && event.key !== "Tab") return false;
      event.preventDefault();
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setHighlight((current) => (current + delta + choices.length) % choices.length);
      return true;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setHighlight(event.key === "Home" ? 0 : choices.length - 1);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      pick(choices[highlight]);
      return true;
    }
    return false;
  };

  const menu = <ChatContextMenu id={listId} open={open} choices={choices} highlight={highlight} onPick={pick} onHighlight={setHighlight} />;
  // The textarea keeps focus, so it names the list and its highlighted option for assistive tech.
  const inputAria = open
    ? { "aria-controls": listId, "aria-activedescendant": choices[highlight] ? chatContextOptionId(listId, highlight) : undefined }
    : {};
  return { command, menu, onKeyDown, inputAria };
}

const chatContextOptionId = (listId: string, index: number) => `${listId}-option-${index}`;

function ChatContextMenu({ id, open, choices, highlight, onPick, onHighlight }: {
  id: string;
  open: boolean;
  choices: ChatContextSource[];
  highlight: number;
  onPick: (source: ChatContextSource) => void;
  onHighlight: (index: number) => void;
}) {
  const motion = useMenuMotion(open);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-chat-context-index="${highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);
  if (!motion.shown) return null;
  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={t("composer.chatContext.aria")}
      data-chat-context-menu
      className={cn("absolute bottom-full left-2 z-20 mb-2 max-h-80 w-80 max-w-[calc(100%-1rem)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", motion.className)} {...motion.exitProps}
    >
      <div className="border-b border-hairline/20 px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-secondary">
        {t("composer.chatContext.title")}
      </div>
      {choices.length === 0 && <div className="px-3 py-2.5 text-xs text-ink-secondary">{t("composer.chatContext.none")}</div>}
      {choices.map((source, index) => (
        <button
          key={source.threadId}
          id={chatContextOptionId(id, index)}
          type="button"
          role="option"
          aria-selected={index === highlight}
          data-chat-context-index={index}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(source)}
          onMouseEnter={() => onHighlight(index)}
          className={cn("flex w-full items-center gap-3 px-3 py-2.5 text-left", index === highlight ? "bg-raised-hover" : "")}
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <MessageSquare size={15} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium text-ink">{source.title ? localizedTaskTitle(source.title) : t("task.untitledChat")}</span>
            <span className="block truncate text-xs text-ink-secondary">{source.ownerName}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
