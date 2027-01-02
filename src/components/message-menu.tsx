import { inboxIsChat, openInboxWork } from "@/state/inbox";
import { useStoreSelector } from "@/state/store-select";
import { Bell, Share, BookmarkPlus, CircleCheck, Code, Copy, Download, Eye, Pencil, Pin, PinOff, RefreshCw, Reply, Square, Volume2 } from "lucide-react";
import { ChangeAlertContext } from "./routines/ChangeAlerts";
import { changeSources } from "@/lib/change-alert";
import { copyText } from "@/lib/copy-text";
import { downloadMarkdownTranscript, formatReplyMarkdown, replyFilename } from "@/lib/export-transcript";
import { t } from "@/lib/i18n";
import { isLiveReply } from "@/state/live-reply";
import { createContext, useContext } from "react";
import type { ConfigStatus, Group, Message, useStore } from "@/state/store";
import { ACTION_ICON, type MessageMenuItem } from "@/components/MessageActions";
import { useSpeakAction } from "@/components/SpeakButton";
import { openConversationDialog, TEAM_MEMORY_ITEM, TeamMemorySavesContext } from "@/components/conversation-share/conversation-share";

export type PinAction = { pinned: boolean; onToggle: () => void; hint?: string };

export function useShareWork(text: string, groupId?: string): MessageMenuItem[] {
  return shareWorkItems(useStoreSelector(state => Boolean(state.config?.team)), text, groupId);
}

/** A chat's rows read `team` from their shared context, so a row does not subscribe to the store for it. */
export function shareWorkItems(team: boolean, text: string, groupId?: string): MessageMenuItem[] {
  const assigns = inboxIsChat(), Icon = assigns ? CircleCheck : Share;
  return team && text.trim() ? [{ key: "team-work", icon: <Icon {...ACTION_ICON} />, label: t(assigns ? "home.assign" : "home.share"),
    onSelect: () => openInboxWork({ text, groupId }) }] : [];
}

export const QuickActionsInMenuContext = createContext(false);

export function replyAndCopy(onReply: () => void, text: string): MessageMenuItem[] {
  return [
    { key: "reply", icon: <Reply {...ACTION_ICON} />, label: t("chat.reply"), onSelect: onReply },
    ...(text.trim() ? [{ key: "copy", icon: <Copy {...ACTION_ICON} />, label: t("chat.copyMessage"), onSelect: () => copyText(text) }] : []),
  ];
}

export function roomPin(group: Pick<Group, "id" | "threadId" | "pinnedMessageId">, message: Message, dispatch: ReturnType<typeof useStore>["dispatch"]): PinAction | undefined {
  if (window.ogb?.remoteClient?.active) return undefined;
  const pinned = group.pinnedMessageId === message.id;
  return {
    pinned,
    hint: t("room.pinHint"),
    onToggle: () => dispatch({ type: "pinGroupMessage", groupId: group.id, threadId: group.threadId, messageId: pinned ? "" : message.id }),
  };
}

function pinItem(pin: PinAction | undefined): MessageMenuItem[] {
  if (!pin) return [];
  return [{
    key: "pin",
    icon: pin.pinned ? <PinOff {...ACTION_ICON} /> : <Pin {...ACTION_ICON} />,
    label: pin.pinned ? t("chat.unpinMessage") : t("chat.pinMessage"),
    title: pin.pinned ? t("chat.unpinHint") : pin.hint ?? t("chat.pinHint"),
    onSelect: pin.onToggle,
  }];
}

function idItem(messageId: string): MessageMenuItem {
  return { developer: true, key: "copy-id", icon: <Copy {...ACTION_ICON} />, label: t("chat.copyMessageId"), onSelect: () => copyText(messageId) };
}

/** "Save to team memory" on a message of a team bot's conversation; nothing in a group chat or off a team. */
function useTeamMemoryItem(text: string, messageId: string, botId?: string, threadId?: string): MessageMenuItem[] {
  const offered = useContext(TeamMemorySavesContext);
  if (!offered || !botId || !threadId || !text.trim() || messageId.startsWith("optimistic-")) return [];
  return [{ key: TEAM_MEMORY_ITEM, icon: <BookmarkPlus {...ACTION_ICON} />, label: t("teamMemorySave.menu"),
    onSelect: () => openConversationDialog({ kind: "memory", botId, threadId, messageId, text }) }];
}

export function useBotMessageMenu({
  text,
  botId,
  threadId,
  messageId,
  voiceId,
  playbackRate,
  tts,
  localVoice,
  canSpeak,
  canWatch,
  viewRaw,
  onTeach, onExplain, onRepeat, onFinding,
  onToggleRaw,
  onRegenerate,
  pin,
  reply,
}: {
  text: string;
  botId?: string;
  /** The bot's conversation the message is in; a group chat names none. */
  threadId?: string;
  messageId: string;
  voiceId?: string;
  playbackRate?: number;
  tts: ConfigStatus["tts"];
  localVoice: boolean;
  canSpeak: boolean;
  canWatch?: boolean;
  viewRaw: boolean;
  onFinding?: () => void;
  onRepeat?: () => void;
  onExplain?: () => void;
  onTeach?: () => void;
  onToggleRaw: () => void;
  onRegenerate?: () => void;
  pin?: PinAction;
  reply?: { author: string; at: number; text?: string };
}): MessageMenuItem[] {
  const speak = useSpeakAction({ text, botId, messageId, voiceId, playbackRate, tts, localVoice });
  const watch = useContext(ChangeAlertContext);
  const teamMemory = useTeamMemoryItem(text, messageId, botId, threadId);
  const items: MessageMenuItem[] = [];
  // Once a voice is set up, Read this aloud is its own button in the hover bar; the menu keeps only the setup hint.
  if (canSpeak && text && !speak.ready) {
    items.push({
      key: "speak",
      icon: speak.mine ? <Square {...ACTION_ICON} /> : <Volume2 {...ACTION_ICON} />,
      label: speak.mine ? t("chat.speak.stop") : t("chat.speak.read"),
      title: speak.label,
      disabled: !speak.ready,
      onSelect: speak.toggle,
    });
  }
  if (text) {
    items.push({
      key: "raw",
      developer: !viewRaw, // Simple keeps the row only to get back from raw text already showing
      icon: viewRaw ? <Eye {...ACTION_ICON} /> : <Code {...ACTION_ICON} />,
      label: t(viewRaw ? "chat.showRenderedMarkdown" : "chat.showRawMarkdown"),
      onSelect: onToggleRaw,
    });
  }
  if (reply && text.trim() && !isLiveReply({ id: messageId })) {
    if (watch && botId && threadId && canWatch && !messageId.startsWith("optimistic-")) {
      const sources = changeSources(text);
      if (sources.length) items.push({ key: "watch", icon: <Bell {...ACTION_ICON} />, label: t("changeAlert.menu"), onSelect: () => watch(sources) });
    }
    items.push({
      key: "share-result",
      icon: <Share {...ACTION_ICON} />,
      label: t("result.share"),
      onSelect: () => openConversationDialog({ kind: "result", messageId, text }),
    }, {
      key: "download",
      icon: <Download {...ACTION_ICON} />,
      label: t("chat.export.download"),
      onSelect: () => downloadMarkdownTranscript(replyFilename(reply.author, reply.at), formatReplyMarkdown({ text: reply.text ?? text, author: reply.author, at: reply.at })),
    });
  }
  if (onFinding && onTeach && text) items.push({key:"finding",icon:<CircleCheck {...ACTION_ICON}/>,label:t("finding.open"),onSelect:onFinding,idleOnly:true});
  if (onRepeat && onTeach && text) items.push({ key:"repeat", icon:<RefreshCw {...ACTION_ICON} />, label:t("repeat.open"), onSelect:onRepeat, idleOnly:true });
  if (onExplain && onTeach && text) items.push({ key:"explain", icon:<Eye {...ACTION_ICON} />, label:t("evidence.why"), onSelect:onExplain, idleOnly:true });
  if (onTeach && text) items.push({ key: "teach", icon: <Pencil {...ACTION_ICON} />, label: t("lesson.teach"), onSelect: onTeach, idleOnly: true });
  if (onRegenerate) items.push({ key: "regenerate", icon: <RefreshCw {...ACTION_ICON} />, label: t("chat.regenerate"), onSelect: onRegenerate, idleOnly: true });
  items.push(...teamMemory, ...pinItem(pin), idItem(messageId));
  return items;
}

/** `save`: the message's "Save to team memory", as the bot menu's hook made it. */
export function userMessageMenu({ messageId, onEdit, pin, save = [] }: { messageId: string; onEdit?: () => void; pin?: PinAction; save?: MessageMenuItem[] }): MessageMenuItem[] {
  return [
    ...(onEdit ? [{ key: "edit", icon: <Pencil {...ACTION_ICON} />, label: t("chat.editMessage"), onSelect: onEdit, idleOnly: true }] : []),
    ...save,
    ...pinItem(pin),
    idItem(messageId),
  ];
}
