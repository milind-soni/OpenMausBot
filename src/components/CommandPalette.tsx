import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { memo, useId, useEffect, useRef, useState } from "react";
import { MessageSquare, Search, Sparkles, SunMoon, Users, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { useMessageSearch } from "@/hooks/use-message-search";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { useMediaQuery } from "@/lib/use-media-query";
import { openBot } from "@/state/store";
import { useBotsApartFromTurns, useGroupsApartFromTurns, type BotApartFromTurns, type GroupApartFromTurns } from "@/state/apart-from-turns";
import { useStoreRef } from "@/state/store-ref";
import { useActiveLocale } from "@/lib/use-active-locale";
import { rankByName } from "@/lib/palette-rank";
import { useShowThreads } from "@/lib/thread-preferences";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { imeComposing } from "@/lib/send-key";
import { readColorScheme } from "@/lib/color-scheme";
import { applySkinChoice, THEME_SKINS } from "@/lib/skins";

type PaletteEntry =
  | { kind: "bot"; bot: BotApartFromTurns }
  | { kind: "room"; group: GroupApartFromTurns }
  | { kind: "skills" }
  | { kind: "theme" }
  | { kind: "message"; hit: SearchHit };

const OPEN_EVENT = "omb:open-command-palette";

export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export const CommandPalette = memo(function CommandPalette({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);

  return open ? <PaletteDialog onClose={() => setOpen(false)} /> : null;
});

function PaletteDialog({ onClose }: { onClose: () => void }) {
  const store = useStoreRef(), dispatch = store.dispatch, allBots = useBotsApartFromTurns(), groups = useGroupsApartFromTurns();
  useActiveLocale();
  const showThreads = useShowThreads();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);

  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const narrow = useMediaQuery("(max-width: 480px)");
  useModalDialog(dialog, onClose);
  useEffect(() => { input.current?.focus(); }, []);

  const q = query.trim().toLowerCase();
  const { hits: messageHits, loading, failed, retry } = useMessageSearch(q, 12, 150);

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor, messageHits]);


  const bots = rankByName(allBots.filter((b) => !b.hidden), q);
  const rooms = rankByName(groups.map((group) => ({ ...group, name: groupDisplayName(group) })), q);
  const skillsCommand = t("sidebar.nav.skills").toLowerCase().includes(q) || "skills".includes(q);
  const themeCommand = t("palette.toggleTheme").toLowerCase().includes(q);
  const entries: PaletteEntry[] = [
    ...bots.map((bot): PaletteEntry => ({ kind: "bot", bot })),
    ...rooms.map((group): PaletteEntry => ({ kind: "room", group })),
    ...(skillsCommand ? [{ kind: "skills" } as const] : []),
    ...(themeCommand ? [{ kind: "theme" } as const] : []),
    ...(q ? messageHits.map((hit): PaletteEntry => ({ kind: "message", hit })) : []),
  ];
  const selected = entries.length ? Math.min(cursor, entries.length - 1) : 0;

  const activate = async (entry: PaletteEntry) => {
    if (entry.kind === "message") {
      const hit = entry.hit;
      try {
        await landOnSearchHit(hit, store.state(), dispatch, showThreads);
      } catch (error) {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } else if (entry.kind === "skills") {
      dispatch({ type: "showSkills" });
    } else if (entry.kind === "theme") {
      applySkinChoice(readColorScheme() === "dark" ? THEME_SKINS.light : THEME_SKINS.dark);
    } else if (entry.kind === "bot") {
      const bot = store.state().bots.find((candidate) => candidate.id === entry.bot.id);
      if (bot) openBot(dispatch, bot, showThreads);
    } else {
      dispatch({ type: "select", id: entry.group.id });
    }
    onClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (imeComposing(e.nativeEvent)) { e.stopPropagation(); return; }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(entries.length ? (selected + 1) % entries.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(entries.length ? (selected - 1 + entries.length) % entries.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = entries[selected];
      if (entry) void activate(entry);
    }
  };

  const roomOffset = bots.length;
  const skillsOffset = bots.length + rooms.length;
  const themeOffset = skillsOffset + (skillsCommand ? 1 : 0);
  const messageOffset = themeOffset + (themeCommand ? 1 : 0);

  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode, twoLine = false) => (
    <button
      key={key}
      id={`${listId}-${index}`}
      role="option"
      aria-selected={index === selected}
      tabIndex={-1}
      onMouseDown={(event) => event.preventDefault()}
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer must not steal the keyboard selection.
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-start",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-menu-active" : "hover:bg-menu-hover",
      )}
    >
      {children}
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center ui-scrim ui-scrim-light px-3 pt-[min(14dvh,120px)] sm:px-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialog} tabIndex={-1} role="dialog" data-look="dialog"
        aria-modal="true"
        aria-label={t("palette.label")}
        className="popover-surface flex max-h-[min(480px,72dvh)] w-full max-w-[560px] flex-col overflow-hidden rounded-[var(--radius-menu)] border border-hairline/50 bg-menu shadow-(--shadow-float)"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-hairline/40 px-4 py-2 focus-within:border-focus">
          <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <input
            ref={input}
            dir="auto"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={entries.length ? `${listId}-${selected}` : undefined}
            onKeyDown={onKeyDown}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("commandPalette.searchLabel")}
            placeholder={narrow ? t("sidebar.search") : t("commandPalette.searchPlaceholder")}
            className="min-w-0 flex-1 text-ellipsis bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <button type="button" onClick={onClose} aria-label={t("common.close")} className="flex h-8 min-w-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-menu-hover hover:text-ink">
            {narrow ? <X size={16} aria-hidden="true" /> : <kbd aria-hidden="true" className="rounded-md border border-hairline/40 px-1.5 py-0.5 text-[12px]">Esc</kbd>}
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-2">
          <div id={listId} role="listbox" aria-label={t("palette.label")}>
            {bots.length > 0 && (
              <div className="px-3 pb-1 pt-1.5 text-[12px] font-medium text-ink-tertiary">
                {t("palette.bots")}
              </div>
            )}
            {bots.map((bot, i) =>
              row(
                `bot:${bot.id}`,
                i,
                () => void activate({ kind: "bot", bot }),
                <>
                  <BotAvatar bot={bot} state="happy" size={22} animated={false} />
                  <span className="truncate text-[14px] text-ink">{bot.name}</span>
                  {bot.title && (
                    <span className="min-w-0 truncate text-[13px] text-ink-secondary">{bot.title}</span>
                  )}
                </>,
              ),
            )}
            {rooms.length > 0 && (
              <div className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
                {t("palette.groups")}
              </div>
            )}
            {rooms.map((group, i) =>
              row(
                `room:${group.id}`,
                roomOffset + i,
                () => void activate({ kind: "room", group }),
                <>
                  <Users size={16} aria-hidden="true" className="mx-[3px] shrink-0 text-ink-secondary" />
                  <span className="truncate text-[14px] text-ink">{groupDisplayName(group)}</span>
                </>,
              ),
            )}
            {(skillsCommand || themeCommand) && (
              <div className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
                {t("palette.commands")}
              </div>
            )}
            {skillsCommand &&
              row(
                "command:skills",
                skillsOffset,
                () => void activate({ kind: "skills" }),
                <>
                  <Sparkles size={16} aria-hidden="true" className="mx-[3px] shrink-0 text-ink-secondary" />
                  <span className="truncate text-[14px] text-ink">{t("sidebar.nav.skills")}</span>
                </>,
              )}
            {themeCommand &&
              row(
                "command:theme",
                themeOffset,
                () => void activate({ kind: "theme" }),
                <>
                  <SunMoon size={16} aria-hidden="true" className="mx-[3px] shrink-0 text-ink-secondary" />
                  <span className="truncate text-[14px] text-ink">{t("palette.toggleTheme")}</span>
                </>,
              )}
            {q && messageHits.length > 0 && (
              <div className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
                {t("palette.messages")}
              </div>
            )}
            {q &&
              messageHits.map((hit, i) => {
                const before = hit.snippet.slice(0, hit.matchStart);
                const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
                const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
                return row(
                  `msg:${hit.threadId}:${hit.messageId}`,
                  messageOffset + i,
                  () => void activate({ kind: "message", hit }),
                  <>
                    <span className="flex items-center gap-2 truncate text-[13px] font-medium text-ink">
                      <MessageSquare size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                      {hit.name}
                      {hit.task ? <span className="font-normal text-ink-secondary"> · {hit.task}</span> : null}
                    </span>
                    <span dir="auto" className="line-clamp-2 [overflow-wrap:anywhere] text-[13px] text-ink-secondary">
                      {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
                    </span>
                  </>,
                  true,
                );
              })}
          </div>
          {failed ? (
            <div className="flex flex-wrap items-center justify-center gap-2 px-3 py-2 text-[13px] text-ink-secondary">
              <span role="status">{t("chat.find.failed")}</span>
              <button type="button" className="ui-button ui-button-sm" onClick={() => { retry(); input.current?.focus(); }}>{t("chat.retry")}</button>
            </div>
          ) : entries.length === 0 && (
            <div role="status" className="px-3 py-6 text-center text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
              {loading ? t("chat.find.searching") : q ? t("sidebar.noMatch", { query }) : t("palette.empty")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
