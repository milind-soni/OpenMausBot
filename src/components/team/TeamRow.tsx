import { useRef, type MouseEvent, type ReactNode } from "react";
import { Loader2, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { memoInLocale } from "@/lib/locale-memo";
import { stateForBot } from "@/lib/mascot";
import type { Bot, Group, InstanceInfo } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import type { DirectChat } from "../../../shared/direct-messages";
import { withoutWorkNews } from "../inbox/waiting";
import { groupWaits, lastLine, lastPreviewable } from "../sidebar-preview";
import { useVisibleMessages } from "../Sidebar";
import { HereDot } from "../TeamPresence";
import { PersonFace } from "../TeamOwner";
import { useBotUnread } from "../unread-notice";
import { BotFace } from "./BotFace";
import { conversationName } from "./conversations";
import type { RowChat } from "./list";
import { LIST_ROW, ROW_LINE, ROW_NAME } from "./look";

export const FACE = 36;

export interface RowActions {
  bot: (bot: Bot, chat: RowChat) => void;
  group: (group: Group) => void;
  person: (email: string) => void;
  menu: (target: { kind: "bot" | "group"; id: string }, x: number, y: number) => void;
}

export const GroupFace = () => (
  <span aria-hidden="true" className="flex shrink-0 items-center justify-center rounded-full bg-ink/[0.08] text-ink-secondary" style={{ width: FACE, height: FACE }}><Users size={16} /></span>
);

export function Row({ face, name, role, working = false, waiting = false, line, status = false, here = false, unread = false, attention = false, selected = false, compact, onOpen, onMenu, ...data }: {
  face: ReactNode;
  name: string;
  role?: string;
  working?: boolean;
  waiting?: boolean;
  line?: string;
  /** The line is the app's own news, not words somebody wrote, so it reads as a sentence. */
  status?: boolean;
  here?: boolean;
  unread?: boolean;
  /** The line asks the person for something, so it reads in full ink. */
  attention?: boolean;
  selected?: boolean;
  compact: boolean;
  onOpen: () => void;
  onMenu?: (x: number, y: number) => void;
} & Record<`data-${string}`, string | undefined>) {
  const menu = (event: MouseEvent<HTMLElement>) => {
    if (!onMenu) return;
    event.preventDefault();
    // The ContextMenu key's event carries no useful place.
    const box = event.currentTarget.getBoundingClientRect(), keyed = event.clientX === 0 && event.clientY === 0;
    onMenu(keyed ? box.left + 48 : event.clientX, keyed ? box.top + box.height / 2 : event.clientY);
  };
  return (
    <button type="button" data-team-row="" {...data} aria-current={selected ? "page" : undefined}
      onClick={onOpen} onContextMenu={menu} className={cn(LIST_ROW, compact && "justify-center px-0", !compact && "ms-3 w-[calc(100%-0.75rem)]", selected ? "bg-raised" : "hover:bg-ink/[0.045]")}>
      <span aria-hidden="true" title={compact ? name : undefined} className="relative flex shrink-0">
        {face}
        {waiting && !compact && <span title={t("sidebar.preview.waiting")} className="absolute -end-1 -bottom-1 flex size-4 origin-center items-center justify-center text-[15px] font-semibold leading-none text-warning animate-waiting-pulse motion-reduce:animate-none">!</span>}
        {compact && unread && <span className="absolute -end-0.5 -top-0.5 size-2.5 rounded-full border-2 border-panel bg-accent" />}
      </span>
      <span className={cn("flex min-w-0 flex-1 flex-col", compact && "sr-only")}>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn(ROW_NAME, "min-w-0 shrink")}>{name}</span>
          {working && <Loader2 size={13} aria-hidden="true" data-sidebar-working-spinner className="shrink-0 animate-spin text-success motion-reduce:animate-none" />}
          {role && <span data-bot-role="" title={role} className="min-w-0 truncate text-[12px] leading-4 text-ink-secondary">{role}</span>}
        </span>
        {line && <span dir="auto" className={cn(ROW_LINE, attention && "text-ink", status && "first-letter:uppercase")}>{line}</span>}
      </span>
      {!compact && unread && <span className="flex size-4 shrink-0 items-center justify-center"><span aria-hidden="true" className="size-2 rounded-full bg-accent" /></span>}
      {here && <span className="sr-only">{t("teamList.here")}</span>}
      {unread && <span className="sr-only">{t("task.unread")}</span>}
    </button>
  );
}

const botIntro = (bot: Bot) => bot.description.trim();

export const BotRow = memoInLocale(function BotRow({ bot, needsYou, paused, instances, selected, compact, actions, ...chat }: RowChat & {
  bot: Bot;
  /** What waits for the person, in a few words, on their own MausBot's row. */
  needsYou?: string;
  paused: boolean;
  instances: InstanceInfo[];
  selected: boolean;
  compact: boolean;
  actions: RowActions;
}) {
  const visible = withoutWorkNews(useVisibleMessages(bot)), newest = lastPreviewable(visible);
  const { noticing } = useBotUnread(bot);
  const kept = useRef<{ threadId: string; line: string; status: boolean } | null>(null);
  const named = (threadId: string | null | undefined) => bot.tasks?.find((task) => task.threadId === threadId);
  // Only the conversation on hand has its messages here: a row never quotes the shared chat as if it were the person's own.
  const onHand = chat.threadId === bot.threadId || (selected && chat.mine);
  const said = !onHand || chat.shared ? "" : newest?.helperIntro ? t("teamHome.hiAnyone", { bot: bot.name }) : lastLine(bot, visible, instances, false);
  if (said) kept.current = { threadId: bot.threadId, line: said, status: newest?.kind === "activity" };
  const elsewhere = chat.unread && !chat.shared && !onHand ? named(chat.threadId) : undefined;
  const last = !elsewhere && (said || named(kept.current?.threadId)) ? kept.current : null;
  const waits = chat.waiting && !paused;
  const role = bot.title.trim() || undefined;
  const line = needsYou ? needsYou
    : paused ? t("pause.badge")
      : chat.shared ? t("teamList.sharedNews") : elsewhere ? conversationName(elsewhere) : last?.line ?? botIntro(bot);
  return <Row data-sidebar-bot-row={bot.id} data-look="sidebar-bot" compact={compact} selected={selected} name={bot.name} role={role} working={chat.working} waiting={waits} line={line} status={last?.status}
    unread={!selected && (Boolean(needsYou) || chat.unread || waits)} attention={Boolean(needsYou) || waits}
    face={<BotFace bot={bot} animated={chat.working || noticing} state={stateForBot({ ...bot, busy: chat.working, messages: onHand ? visible : [] })} />}
    onOpen={() => actions.bot(bot, chat)} onMenu={(x, y) => actions.menu({ kind: "bot", id: bot.id }, x, y)} />;
});

export const GroupRow = memoInLocale(function GroupRow({ group, line, selected, compact, actions }: { group: Group; line?: string; selected: boolean; compact: boolean; actions: RowActions }) {
  return <Row data-sidebar-group-row={group.id} compact={compact} selected={selected} name={groupDisplayName(group)} line={line} face={<GroupFace />}
    unread={!selected && (group.unread || groupWaits(group))} attention={groupWaits(group)}
    onOpen={() => actions.group(group)} onMenu={(x, y) => actions.menu({ kind: "group", id: group.id }, x, y)} />;
});

export const PersonRow = memoInLocale(function PersonRow({ person, direct, selected, compact, actions }: { person: TeamPerson; direct: DirectChat; selected: boolean; compact: boolean; actions: RowActions }) {
  const line = direct.last && (direct.last.mine ? t("sidebar.preview.you", { text: direct.last.text }) : direct.last.text);
  return <Row data-direct-email={person.email} compact={compact} selected={selected} name={person.name} line={line} here={person.here} unread={!selected && direct.unread} onOpen={() => actions.person(person.email)}
    face={<span className="relative inline-flex"><PersonFace person={person} size={FACE} />{person.here && <HereDot size={FACE} />}</span>} />;
});
