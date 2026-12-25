import { useMemo, useRef, useState, type ReactNode } from "react";
import { Pencil } from "lucide-react";

import { t } from "@/lib/i18n";
import { mcpServersForBot, useMcpServers } from "@/lib/mcp-servers";
import type { Bot } from "@/state/store";
import { ownerOf, useTeamPeople } from "@/state/team-people";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { BotAvatar } from "../Avatar";
import { AskToChat } from "../bot-access/AskToChat";
import { AvatarEditorCard } from "../bot-panel/AvatarEditorCard";
import { usePlaceChoices } from "../bot-panel/ComputerTab";
import { allLibraryItems, libraryItems } from "../bot-panel/library-items";
import { panelMemoryNotes } from "../bot-panel/memory-notes";
import { useBotLibrary } from "../bot-panel/use-bot-library";
import { useMemoryDoc } from "../bot-panel/use-memory-doc";
import { useModelSubject, type useSettingBodies } from "../bot-panel/use-setting-bodies";
import { useBotApps } from "../bot-settings/useBotApps";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { hasOlderConversations } from "./BotConversations";
import { useConversationActions } from "./BotConversationActions";
import { BotInlineText } from "./BotInlineText";
import { homeRows, type BotPage, type BotReach } from "./BotPages";
import { BotRow } from "./BotRow";

export interface BotPageContext {
  bot: Bot;
  derived: ReturnType<typeof useBotSettingsDerived>;
  bodies: ReturnType<typeof useSettingBodies>;
  reach: BotReach;
}
type RowProps = BotPageContext & { onOpen: () => void };

function MemoryRow({ bot, reach, onOpen }: RowProps) {
  const memory = useMemoryDoc(bot);
  const notes = memory.docs && panelMemoryNotes(memory.docs).length;
  const value = bot.memoryEnabled === false ? t("botPanel.memory.off") : notes === null ? undefined : notes || t("botPanel.memory.nothingYet");
  return <BotRow data-bot-page="memory" label={t(reach.level === "edit" ? "botPanel.page.memory" : "botPanel.memory.aboutYou")} value={value} onClick={onOpen} />;
}

function ModelRow({ bot, bodies, onOpen }: RowProps) {
  const { threadId } = useModelSubject(bot);
  return <BotRow data-bot-page="model" label={t("model.simple.model")} line={threadId ? t("botPanel.thisConversation") : undefined} value={bodies.values.model} onClick={onOpen} />;
}

function AppsRow({ bot, onOpen }: RowProps) {
  const apps = useBotApps(bot);
  const { servers } = useMcpServers(true);
  const on = apps.apps.filter((app) => app.scope !== null).length + (servers ? mcpServersForBot(servers, bot.mcpServers, bot.id).length : 0);
  return <BotRow data-bot-page="apps" label={t("botPanel.page.apps")} value={apps.phase === "loading" || !servers ? undefined : on || t("botPanel.none")} onClick={onOpen} />;
}

function ComputerRow({ bot, onOpen }: RowProps) {
  const { options, current } = usePlaceChoices(bot);
  if (current === "auto" && !options.some((option) => option.value !== "auto" && !option.disabled)) return null;
  return <BotRow data-bot-page="computer" label={t("botPanel.tab.computer")} value={options.find((option) => option.value === current)?.label} onClick={onOpen} />;
}

function FilesRow({ bot, reach, onOpen }: RowProps) {
  const remote = useBotLibrary(bot), local = useMemo(() => libraryItems(bot), [bot]);
  const { pages, apps, shared, unshared } = useMemo(() => allLibraryItems(bot, local, remote), [bot, local, remote]);
  const count = pages.length + apps.length + shared.length + unshared.length;
  if (!count && !(reach.admin && bot.cwd)) return null;
  return <BotRow data-bot-page="files" label={t("botPanel.library.files")} value={count || undefined} onClick={onOpen} />;
}

function ConversationRow({ bot, onOpen }: RowProps) {
  return useConversationActions(bot).length > 0 ? <BotRow data-bot-page="conversation" label={t("botPanel.page.conversation")} onClick={onOpen} /> : null;
}

const ROWS: Partial<Record<BotPage, (props: RowProps) => ReactNode>> = {
  instructions: ({ bot, onOpen }) => <BotRow data-bot-page="instructions" label={t("botSettings.simple.instructions")} value={bot.soul?.trim() ? undefined : t("botPanel.appsNoneYet")} onClick={onOpen} />,
  memory: MemoryRow,
  model: ModelRow,
  apps: AppsRow,
  automations: ({ derived, onOpen }) => <BotRow data-bot-page="automations" label={t("botPanel.page.automations")} value={derived.activeBotRoutines || t(derived.botRoutines.length ? "botPanel.off" : "botPanel.none")} onClick={onOpen} />,
  computer: ComputerRow,
  files: FilesRow,
  approvals: ({ bodies, onOpen }) => <BotRow data-bot-page="approvals" label={t("botPanel.page.approvals")} value={bodies.values.approval} onClick={onOpen} />,
  conversations: ({ bot, onOpen }) => (hasOlderConversations(bot) ? <BotRow data-bot-page="conversations" label={t("botPanel.conversations.title")} onClick={onOpen} /> : null),
  conversation: ConversationRow,
  more: ({ onOpen }) => <BotRow data-bot-page="more" label={t("botPanel.page.more")} onClick={onOpen} />,
};

function MadeBy({ bot }: { bot: Bot }) {
  const team = useTeamPeople();
  const maker = bot.defaultBot ? null : ownerOf({ createdBy: bot.createdBy }, team);
  if (!maker) return null;
  return <p data-bot-made-by="" className="px-2 text-center text-[13px] leading-5 text-ink-tertiary">{maker.email === team?.me?.email ? t("botPanel.madeByYou") : t("botPanel.madeBy", { name: maker.name })}</p>;
}

/** The bot itself: its face, its name and what it does, which an editor changes where they stand. */
function Hero({ bot, derived, reach }: BotPageContext) {
  const [looks, setLooks] = useState(false);
  const face = useRef<HTMLButtonElement>(null);
  const edits = reach.level === "edit";
  const field = !bot.description.trim() && bot.title.trim() ? "title" : "description";
  const line = bot[field].trim();
  const close = () => { setLooks(false); face.current?.focus(); };
  const avatar = <BotAvatar bot={bot} size={72} state={derived.activeState} label="" />;
  return (
    <div data-bot-hero="" className="relative flex flex-col items-center px-2 text-center">
      {edits ? (
        <button ref={face} type="button" data-bot-face="" aria-label={t("botPanel.avatar.edit")} aria-haspopup="dialog" aria-expanded={looks} onClick={() => setLooks(!looks)}
          className="relative flex rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus">
          {avatar}
          <span aria-hidden="true" className="absolute bottom-0 -end-1 flex size-6 items-center justify-center rounded-full bg-raised-hover text-ink-secondary"><Pencil size={14} strokeWidth={1.75} /></span>
        </button>
      ) : avatar}
      {looks && <>
        <div className="fixed inset-0 z-20" aria-hidden="true" onClick={close} />
        <AvatarEditorCard bot={bot} activeState={derived.activeState} onPatch={derived.patch} onClose={close} />
      </>}
      <h2 id="bot-settings-title" className="mt-2 flex w-full justify-center">
        {edits
          ? <BotInlineText data-bot-edit="name" value={bot.name} name={t("botSettings.simple.name")} required maxLength={BOT_PROFILE_LIMITS.name} clamp="line-clamp-2" className="text-center text-[17px] font-medium leading-6 text-ink" onSave={(name) => derived.patch({ name })} />
          : <span dir="auto" className="px-2 py-0.5 text-[17px] font-medium leading-6 text-ink [overflow-wrap:anywhere]">{bot.name}</span>}
      </h2>
      {edits
        ? <BotInlineText key={field} data-bot-edit="about" value={line} name={t("botPanel.about.name")} placeholder={t("botPanel.about.add")} maxLength={BOT_PROFILE_LIMITS[field]} clamp="line-clamp-3 text-pretty" className="text-center text-[14px] leading-5 text-ink-tertiary" onSave={(next) => derived.patch({ [field]: next })} />
        : line && <p dir="auto" className="px-2 py-0.5 text-[14px] leading-5 text-ink-tertiary text-pretty [overflow-wrap:anywhere]">{line}</p>}
      {!edits && <MadeBy bot={bot} />}
    </div>
  );
}

export function BotPanelHome({ onOpen, ...context }: BotPageContext & { onOpen: (page: BotPage) => void }) {
  const { bot, reach } = context;
  return (
    <>
      <Hero {...context} />
      {reach.level === "view" && <div className="mt-4 flex flex-wrap items-center justify-center gap-2 px-2 [&_button]:flex [&_button]:h-9 [&_button]:items-center [&_button]:bg-control [&_button]:px-4 [&_button]:text-[15px] [&_button]:font-normal [&_button]:text-ink"><AskToChat bot={bot} /></div>}
      <div className="mt-6 flex flex-col gap-6">
        {homeRows(reach).map((group) => (
          <div key={group[0]} className="flex flex-col empty:hidden">
            {group.map((page) => {
              const Row = ROWS[page];
              return Row && <Row key={page} {...context} onOpen={() => onOpen(page)} />;
            })}
          </div>
        ))}
        {reach.level === "edit" && <MadeBy bot={bot} />}
      </div>
    </>
  );
}
