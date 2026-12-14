import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MessageSquare, Search, Sparkles, SunMoon, Users, X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { BotAvatar } from "./Avatar";
import { Layer } from "./Layer";
import { api, openBot } from "@/state/store";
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
  const store = useStoreRef(), dispatch = store.dispatch, allBots = useBotsApartFromTurns(), groups = useGroupsApartFromTurns();
  useActiveLocale();
  const showThreads = useShowThreads();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [messageHits, setMessageHits] = useState<SearchHit[]>([]);
  const [cursor, setCursor] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && !imeComposing(e) && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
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
    if (!open) return;
    setQuery("");
    setMessageHits([]);
    setCursor(0);
  }, [open]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);

  const q = query.trim().toLowerCase();

  useEffect(() => {
    if (!open || !q) {
      setMessageHits([]);
      setSearching(false);
      setSearchFailed(false);
      return;
    }
    setMessageHits([]);
    setSearching(true);
    setSearchFailed(false);
    let alive = true;
    const timer = setTimeout(() => {
      api(`/api/search?q=${encodeURIComponent(q)}&limit=12`)
        .then((result: { hits?: SearchHit[] }) => alive && setMessageHits(result.hits ?? []))
        .catch(() => alive && setSearchFailed(true))
        .finally(() => alive && setSearching(false));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, q, retry]);

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor, messageHits]);

  if (!open) return null;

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
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (imeComposing(e.nativeEvent)) { e.stopPropagation(); return; }
    if (e.defaultPrevented || !(e.target instanceof HTMLInputElement)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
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
      type="button"
      id={`${listId}-${index}`}
      role="option"
      aria-selected={index === selected}
      tabIndex={-1}
      ref={index === selected ? selectedRef : undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer must not steal the keyboard selection.
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex min-h-10 w-full items-center gap-3 rounded-md px-3 py-2 text-start touch:min-h-11",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-menu-active" : "hover:bg-menu-hover",
      )}
    >
      {children}
    </button>
  );

  return (
    <Layer modal>
      <div
        className="ui-scrim ui-scrim-light fixed inset-0 z-50 flex items-start justify-center p-3 pt-[10dvh] sm:p-6 sm:pt-[14dvh]"
        onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
        onKeyDown={onKeyDown}
      >
        <PaletteDialog onClose={() => setOpen(false)}>
          <div className="flex items-center gap-3 border-b border-hairline/40 px-4 py-2 focus-within:border-focus">
            <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
            <input
              ref={inputRef}
              role="combobox"
              dir="auto"
              autoComplete="off"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={entries.length ? `${listId}-${selected}` : undefined}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t("commandPalette.searchLabel")}
              placeholder={t("commandPalette.searchPlaceholder")}
              className="h-9 min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
            <kbd aria-hidden="true" className="shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary max-sm:hidden touch:hidden">
              esc
            </kbd>
            <button type="button" onClick={() => setOpen(false)} aria-label={t("common.close")} title={t("common.close")} className="ui-icon-button ui-button-ghost shrink-0 touch:min-h-10 touch:min-w-10">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            <div id={listId} role="listbox" aria-label={t("palette.label")} aria-busy={searching}>
              {bots.length > 0 && (
                <div aria-hidden="true" className="px-3 pb-1 pt-1.5 text-[12px] font-medium text-ink-tertiary">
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
                    <span title={bot.name} className="truncate text-[14px] text-ink">{bot.name}</span>
                    {bot.title && (
                      <span className="min-w-0 truncate text-[13px] text-ink-secondary">{bot.title}</span>
                    )}
                  </>,
                ),
              )}
              {rooms.length > 0 && (
                <div aria-hidden="true" className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
                  {t("palette.groups")}
                </div>
              )}
              {rooms.map((group, i) =>
                row(
                  `room:${group.id}`,
                  roomOffset + i,
                  () => void activate({ kind: "room", group }),
                  <>
                    <Users size={16} className="mx-[3px] shrink-0 text-ink-secondary" />
                    <span title={groupDisplayName(group)} className="truncate text-[14px] text-ink">{groupDisplayName(group)}</span>
                  </>,
                ),
              )}
              {(skillsCommand || themeCommand) && (
                <div aria-hidden="true" className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
                  {t("palette.commands")}
                </div>
              )}
              {skillsCommand &&
                row(
                  "command:skills",
                  skillsOffset,
                  () => void activate({ kind: "skills" }),
                  <>
                    <Sparkles size={16} className="mx-[3px] shrink-0 text-ink-secondary" />
                    <span className="truncate text-[14px] text-ink">{t("sidebar.nav.skills")}</span>
                  </>,
                )}
              {themeCommand &&
                row(
                  "command:theme",
                  themeOffset,
                  () => void activate({ kind: "theme" }),
                  <>
                    <SunMoon size={16} className="mx-[3px] shrink-0 text-ink-secondary" />
                    <span className="truncate text-[14px] text-ink">{t("palette.toggleTheme")}</span>
                  </>,
                )}
              {q && messageHits.length > 0 && (
                <div aria-hidden="true" className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary">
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
                        <MessageSquare size={13} className="shrink-0 text-ink-secondary" />
                        <span className="truncate" title={hit.name}>{hit.name}</span>
                        {hit.task ? <span className="truncate font-normal text-ink-secondary" title={hit.task}>· {hit.task}</span> : null}
                      </span>
                      <span dir="auto" className="line-clamp-2 break-words text-[13px] text-ink-secondary">
                        {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
                      </span>
                    </>,
                    true,
                  );
                })}
            </div>
            <div role="status" aria-atomic="true">
              {searching && <div className="px-3 py-2 text-[13px] text-ink-secondary">{t("chat.find.searching")}</div>}
              {searchFailed && <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-[13px] text-danger">
                <span>{t("chat.find.failed")}</span>
                <button type="button" className="ui-button ui-button-sm shrink-0" onClick={() => { inputRef.current?.focus(); setRetry((value) => value + 1); }}>{t("common.tryAgain")}</button>
              </div>}
              {entries.length === 0 && !searching && !searchFailed && (
                <div className="px-3 py-6 text-center [overflow-wrap:anywhere] text-[13px] text-ink-secondary">
                  {q ? t("sidebar.noMatch", { query }) : t("palette.empty")}
                </div>
              )}
            </div>
          </div>
        </PaletteDialog>
      </div>
    </Layer>
  );
});

function PaletteDialog({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);
  useEffect(() => { dialog.current?.querySelector("input")?.focus(); }, []);
  return <div ref={dialog} tabIndex={-1} role="dialog" data-look="dialog" aria-modal="true" aria-label={t("palette.label")}
    className="popover-surface flex max-h-[min(480px,75dvh)] w-full max-w-[560px] flex-col overflow-hidden rounded-xl">
    {children}
  </div>;
}
