import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Archive, FolderOpen, MessageCircle, Search, Settings, UsersRound, Zap, type LucideIcon } from "lucide-react";

import { useMessageSearch } from "@/hooks/use-message-search";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { popoutAddress } from "@/lib/chat-popout";
import { cn } from "@/lib/cn";
import { useViewerEmail } from "@/lib/default-bot";
import { landOnSearchHit } from "@/lib/focus-message";
import { t } from "@/lib/i18n";
import { openRoomRow } from "@/lib/last-room-thread";
import { MIN_QUERY, type SearchHit } from "@/lib/search-hit";
import { imeComposing } from "@/lib/send-key";
import { openTeamSheet } from "@/lib/team-sheets";
import type { Action } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useTeamPeople, type TeamPerson } from "@/state/team-people";
import { openBotRow, openTaskRow } from "@/state/thread-navigation";
import { canShare } from "../bot-access/access";
import { Layer } from "../Layer";
import { useSettingsContext, useSettingsPlace } from "../settings/settings-context";
import { searchSettings } from "../settings/settings-index";
import { hitLabel, pageLabel, searchWhere } from "../settings/SettingsNav";
import { PersonFace } from "../TeamOwner";
import { HereDot } from "../TeamPresence";
import { AppsGlyph } from "./AppsGlyph";
import { BotFace } from "./BotFace";
import type { TeamRow } from "./list";
import { GROUP_LABEL, LIST_ROW, ROW_LINE, ROW_NAME } from "./look";
import { aroundMatch, conversationOf, findByName, searchable, WHOLE_WORDS, type Named, type SearchPage } from "./search";
import { FACE, GroupFace } from "./TeamRow";
import { useTeamRows } from "./use-team-rows";

const RECENT = 5, PEOPLE = 6, SETTINGS = 4, MESSAGES = 12;

type Item = Named | { kind: "setting"; key: string; name: string; where: string; action: Action } | { kind: "message"; key: string; name: string; conversation?: string; hit: SearchHit };

/** Settings' score for a word that is in a row's name rather than in its other words. */
const BY_NAME = 50;

const PAGE_ICONS: Record<string, LucideIcon> = { automations: Zap, files: FolderOpen, team: UsersRound, archived: Archive };
const PageIcon = ({ id }: { id: string }) => { const Icon = PAGE_ICONS[id] ?? Settings; return id === "apps" ? <AppsGlyph /> : <Icon size={16} />; };

const Chip = ({ children }: { children: ReactNode }) => (
  <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-secondary">{children}</span>
);

const Person = ({ person }: { person: TeamPerson }) => (
  <span className="relative inline-flex"><PersonFace person={person} size={FACE} />{person.here && <HereDot size={FACE} />}</span>
);

function usePages(): SearchPage[] {
  const admin = useTeamPeople()?.admin === true;
  const archived = useStoreSelector((state) => state.bots.some((bot) => bot.hidden && !bot.movedTo && canShare(bot)));
  return useMemo(() => {
    const pages: SearchPage[] = [{ id: "apps", name: t("sidebar.nav.apps"), words: ["mcp", "connect"], action: { type: "togglePlugins", open: true } }];
    if (admin) pages.push({ id: "team", name: t("teamHome.title"), words: ["people", "members", "invite", "roles", "admins", "spending", "usage", "cost", "money", "price", "billing", "budget", "limits", "history"], action: { type: "showTeam" } });
    pages.push(
      { id: "automations", name: t("sidebar.nav.automations"), words: ["routines", "schedule"], action: { type: "showRoutines", view: "list" } },
      { id: "files", name: t("sidebar.nav.files"), action: { type: "showTeamFiles" } },
    );
    if (archived) pages.push({ id: "archived", name: t("sidebar.archived.title") });
    pages.push({ id: "settings", name: t("sidebar.menu.settings"), action: { type: "toggleAppSettings", open: true, section: "overview" } });
    return pages;
  }, [admin, archived]);
}

function useSettingsFound(query: string): Item[] {
  const context = useSettingsContext(), place = useSettingsPlace();
  return useMemo(() => searchSettings(query, context, (entry) => hitLabel({ entry, elsewhere: false, score: 0 }, place, context), (page) => pageLabel(page, place, context))
    .filter((hit) => !hit.elsewhere && !hit.advanced && !hit.entry.jump && (query.length >= WHOLE_WORDS || hit.score > BY_NAME)).slice(0, SETTINGS)
    .map((hit): Item => ({ kind: "setting", key: `setting:${hit.entry.id}`, name: hitLabel(hit, place, context), where: [t("sidebar.menu.settings"), searchWhere(hit, place, context)?.owner].filter(Boolean).join(" › "),
      action: { type: "toggleAppSettings", open: true, section: hit.entry.page, ...(hit.entry.anchor ? { anchor: hit.entry.anchor } : {}) } })), [query, context, place]);
}

const recentOf = (row: TeamRow): Named[] => {
  if (row.kind === "bot") return [{ kind: "bot", key: row.key, name: row.bot.name, at: row.at, bot: row.bot }];
  return row.kind === "group" ? [{ kind: "group", key: row.key, name: row.group.name, at: row.at, group: row.group }] : [];
};

export function TeamSearch({ onClose }: { onClose: () => void }) {
  const store = useStoreRef(), { dispatch } = store;
  const { bots, groups, selectedId } = useStoreSelector((state) => ({ bots: state.bots, groups: state.groups, selectedId: state.activeView === "chat" ? state.selectedId : null }), sameFields);
  const viewer = useViewerEmail() ?? null;
  const everyone = useTeamPeople()?.people;
  // A chat's own window has no list of direct messages to open one beside, so it offers no person.
  const people = popoutAddress() ? undefined : everyone;
  const pages = usePages();
  const { rows } = useTeamRows(false);
  const [typed, setTyped] = useState("");
  const [cursor, setCursor] = useState(0);
  const dialog = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null), chosen = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const phone = useMediaQuery(PHONE_LAYOUT);
  useModalDialog(dialog, onClose);
  useEffect(() => { field.current?.focus(); }, []);

  const query = typed.trim();
  const { hits, loading, failed, retry } = useMessageSearch(query.length >= MIN_QUERY ? query.toLowerCase() : "", MESSAGES, 150);
  const all = useMemo(() => searchable({ bots, groups, people: people ?? [], pages, viewer }), [bots, groups, people, pages, viewer]);
  const names = useMemo(() => findByName(all, query), [all, query]);
  const settings = useSettingsFound(query);
  const recent = rows.filter((row) => row.key !== selectedId).flatMap((row): Item[] => {
    if (row.kind !== "person") return recentOf(row);
    const person = people?.find((candidate) => candidate.email === row.direct.email);
    return person ? [{ kind: "person", key: row.key, name: person.name, at: row.at, person }] : [];
  }).slice(0, RECENT);
  const others = all.filter((item) => item.kind === "person" && !recent.some((known) => known.key === item.key)).slice(0, PEOPLE);
  const groupsShown: { label?: string; items: Item[] }[] = query
    ? [{ items: [...names, ...settings] }, { label: t("palette.messages"), items: hits.map((hit) => ({ kind: "message", key: `message:${hit.threadId}:${hit.messageId}`, name: hit.name, conversation: conversationOf(hit, bots, groups), hit })) }]
    : [{ items: recent }, { label: t("teamSearch.people"), items: others }];
  const items = groupsShown.flatMap((group) => group.items);
  const at = Math.min(cursor, Math.max(0, items.length - 1));
  useEffect(() => { chosen.current?.scrollIntoView({ block: "nearest" }); }, [at, query, hits]);

  const open = (item: Item) => {
    onClose();
    const state = store.state();
    if (item.kind === "setting") return dispatch(item.action);
    if (item.kind === "page") return item.page.action ? dispatch(item.page.action) : openTeamSheet({ kind: "archived" });
    if (state.pluginsOpen) dispatch({ type: "togglePlugins", open: false });
    if (item.kind === "bot") openBotRow(dispatch, item.bot, false, false);
    else if (item.kind === "group") openRoomRow(dispatch, item.group, state, viewer);
    else if (item.kind === "person") dispatch({ type: "showDirect", peer: item.person.email });
    else if (item.kind === "conversation") openTaskRow(dispatch, item.bot, item.threadId);
    else if (item.kind === "message") void landOnSearchHit(item.hit, state, dispatch, false)
      .catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (imeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return onClose();
    }
    if (event.target !== field.current) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step && items.length) setCursor((at + step + items.length) % items.length);
    else if (event.key === "Enter" && items[at]) open(items[at]);
    else return;
    event.preventDefault();
  };

  const face = (item: Item) => {
    switch (item.kind) {
      case "bot": case "conversation": return <BotFace bot={item.bot} animated={false} />;
      case "person": return <Person person={item.person} />;
      case "page": return <Chip><PageIcon id={item.page.id} /></Chip>;
      case "setting": return <Chip><Settings size={16} /></Chip>;
      case "message": {
        const bot = bots.find((candidate) => candidate.id === item.hit.botId);
        return bot ? <BotFace bot={bot} animated={false} /> : item.hit.groupId ? <GroupFace /> : <Chip><MessageCircle size={16} /></Chip>;
      }
      default: return <GroupFace />;
    }
  };
  const line = (item: Item): ReactNode => {
    switch (item.kind) {
      case "bot": return item.bot.title.trim() || item.bot.description.trim();
      case "person": return item.person.email;
      case "group": return item.group.description;
      case "conversation": return t("teamSearch.with", { name: item.bot.name });
      case "setting": return item.where;
      case "message": { const { before, match, after } = aroundMatch(item.hit); return <>{before}<mark className="bg-transparent text-ink">{match}</mark>{after}</>; }
      default: return null;
    }
  };

  let index = -1;
  return (
    <Layer modal>
      <div className="ui-scrim ui-scrim-light fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12dvh] max-md:p-0"
        onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={onKeyDown}>
        <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("sidebar.search")} data-look="dialog" data-team-search=""
          className="ui-modal flex max-h-[min(560px,76dvh)] w-full max-w-[560px] flex-col overflow-hidden text-ink outline-none max-md:h-full max-md:max-h-none max-md:rounded-none max-md:border-0 max-md:bg-app max-md:pt-[env(safe-area-inset-top)]">
          <div className="flex h-14 shrink-0 items-center gap-3 px-5">
            <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
            <input ref={field} role="combobox" dir="auto" autoComplete="off" spellCheck={false} aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
              aria-activedescendant={items.length ? `${listId}-${at}` : undefined} aria-label={t("teamSearch.label")} placeholder={t("sidebar.search")}
              value={typed} onChange={(event) => { setTyped(event.target.value); setCursor(0); }}
              className="h-full min-w-0 flex-1 bg-transparent text-[15px] leading-5 text-ink outline-none placeholder:text-ink-tertiary touch:text-[16px]" />
            {phone && <button type="button" onClick={onClose} className="-me-2 flex h-10 shrink-0 items-center rounded-full px-2 text-[15px] leading-5 text-ink-secondary hover:text-ink">{t("common.cancel")}</button>}
          </div>
          <div className="ui-modal-divider shrink-0" />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2 max-md:pb-[max(8px,env(safe-area-inset-bottom))]">
            <div id={listId} role="listbox" aria-label={t("teamSearch.label")} aria-busy={loading}>
              {groupsShown.map((group) => group.items.length > 0 && (
                <div key={group.label ?? "first"} role="presentation" className={cn(group.label && "pt-2")}>
                  {group.label && <div aria-hidden="true" className={cn(GROUP_LABEL, "pb-1")}>{group.label}</div>}
                  {group.items.map((item) => {
                    const here = ++index, detail = line(item);
                    return (
                      <button key={item.key} type="button" role="option" id={`${listId}-${here}`} aria-selected={here === at} tabIndex={-1} data-found={item.kind} ref={here === at ? chosen : undefined}
                        // mousemove, not mouseenter: rows shifting under a resting pointer must not steal the keyboard selection.
                        onMouseMove={() => setCursor(here)} onMouseDown={(event) => event.preventDefault()} onClick={() => open(item)}
                        className={cn(LIST_ROW, here === at && "bg-menu-active")}>
                        {face(item)}
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className={ROW_NAME}>{item.name}{item.kind === "message" && item.conversation && <span className="text-ink-tertiary"> · <bdi>{item.conversation}</bdi></span>}</span>
                          {detail && <span dir="auto" className={ROW_LINE}>{detail}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            <div role="status">
              {loading && <span className="sr-only">{t("chat.find.searching")}</span>}
              {failed && <p className="flex h-9 items-center justify-between px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("chat.find.failed")}
                <button type="button" onClick={() => { field.current?.focus(); retry(); }} className="text-ink hover:underline">{t("common.tryAgain")}</button></p>}
              {query && items.length === 0 && !loading && !failed && <p className="truncate px-[9px] py-2 text-[14px] leading-5 text-ink-tertiary">{t("sidebar.noMatch", { query })}</p>}
            </div>
          </div>
        </div>
      </div>
    </Layer>
  );
}
