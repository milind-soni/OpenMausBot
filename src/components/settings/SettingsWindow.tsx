import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, X } from "lucide-react";
import { imeComposing } from "@/lib/send-key";
import { useBackLayer } from "@/hooks/use-back-layer";
import { opensPopupNow } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { glassPopupFrameStyle, glassPopupTopInset, GLASS_POPUP_GUTTER } from "@/lib/glass-popup";
import { scrollWithin } from "@/lib/scroll-within";
import { useMediaQuery } from "@/lib/use-media-query";
import { setAdvancedMode } from "@/lib/interface-mode";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { useIsTopLayer } from "../Layer";
import { LicenseExpiryBanner } from "../LicenseExpiryBanner";
import { SeatLimitBanner } from "../LicenceCard";
import { shortcutLabel } from "../ShortcutHint";
import { ToolPageHeader } from "../ToolPageShell";
import { SettingsLook } from "../SettingsPrimitives";
import { SettingsPageBody } from "./pages/SettingsPageBody";
import { useSwitchToComputer } from "./inert";
import { KEY_CATALOG, keyHidden, keyMatches, type KeyEntry } from "../keys/key-catalog";
import { openKeySettings } from "../keys/key-focus";
import { useSettingsContext, useSettingsPlace } from "./settings-context";
import { needsAdvanced, pageById, resolveSettingsTarget, searchSettings, visiblePages, type SearchHit, type SettingsPageId } from "./settings-index";
import { SettingsShellContext, type SettingsShell, type SettingsSub } from "./settings-shell";
import { SettingsNav, hitLabel, pageLabel } from "./SettingsNav";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { SettingsSkeletonCard, SettingsUnreachable } from "./SettingsStates";

const NARROW = "(max-width: 767.98px)";
const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
const OPENED = "omb-settings-opened";

function markOpened(): void {
  try { if (!localStorage.getItem(OPENED)) localStorage.setItem(OPENED, String(Date.now())); } catch { /* storage may be blocked */ }
}

/** Opening a found row: scroll the pane (only the pane) to it, focus its control and mark it for a moment. */
export function revealAnchor(scroller: HTMLElement | null, anchor: string | null): void {
  if (!scroller || !anchor) return;
  const block = scroller.querySelector<HTMLElement>(`[data-settings-block="${CSS.escape(anchor)}"]`);
  if (!block) return;
  // A row (a block drawn as `contents` has no box of its own) lands a third of the way down the pane, focused and lit.
  const target = getComputedStyle(block).display === "contents" ? block.firstElementChild as HTMLElement | null ?? block : block;
  const header = scroller.querySelector<HTMLElement>("[data-settings-header]");
  const isRow = target !== block || block.matches("[data-setting-row], [data-setting-row] *");
  if (isRow) {
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
    target.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
  } else scrollWithin(scroller, block, "start", (header?.offsetHeight ?? 96) + 8);
  target.setAttribute("data-settings-highlight", "");
  window.setTimeout(() => target.removeAttribute("data-settings-highlight"), 1200);
}

export function SettingsWindow({ paged = false }: { paged?: boolean }) {
  const { capabilities } = useDesktopCapabilities();
  const isTop = useIsTopLayer();
  const section = useStoreSelector((state) => state.appSettingsSection), asked = useStoreSelector((state) => state.appSettingsAnchor), config = useStoreSelector((state) => state.config);
  const unreachable = useStoreSelector((state) => Boolean(state.error)), dispatch = useStoreDispatch();
  const ctx = useSettingsContext();
  const place = useSettingsPlace();
  const narrow = useMediaQuery(NARROW, false);
  const target = resolveSettingsTarget(section, ctx);
  const landing = asked ?? target.anchor ?? null;
  const [anchor, setAnchor] = useState<string | null>(landing);
  const [narrowPage, setNarrowPage] = useState(section !== "overview");
  const [query, setQuery] = useState("");
  const [sub, setSub] = useState<SettingsSub | null>(null);
  const [headerAction, setHeaderAction] = useState<ReactNode | null>(null);
  // Bumped when a page whose code was still loading arrives, so a link into it lands on its row then.
  const [arrived, setArrived] = useState(0);
  const pages = visiblePages(ctx);
  const page = pageById(target.page);
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setAnchor(landing); setNarrowPage((open) => open || section !== "overview"); }, [section, landing]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (anchor) revealAnchor(scrollRef.current, anchor);
      else if (scrollRef.current) scrollRef.current.scrollTop = 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [anchor, target.page, arrived]);
  useEffect(() => window.ogb?.onOpenAppSettings?.(() => setQuery("")), []);
  useEffect(markOpened, []);

  const hits = useMemo(() => searchSettings(query, ctx, (entry) => hitLabel({ entry, elsewhere: false, score: 0 }, place, ctx),
    (candidate) => pageLabel(candidate, place, ctx)), [query, ctx, place]);

  const keyHits = useMemo(() => (ctx.client || !query.trim() ? [] : KEY_CATALOG.filter((entry) => !keyHidden(entry.id, config) && keyMatches(entry, query.trim().toLowerCase(), config)).slice(0, 8)), [ctx.client, query, config]);
  const lastHit = useRef<string | null>(null);
  const openKey = (entry: KeyEntry) => {
    if (narrow) lastHit.current = entry.id;
    else setQuery("");
    setNarrowPage(true);
    dispatch(entry.uses ? openKeySettings(entry.uses, entry.id) : openKeySettings(entry.id));
  };
  const computer = useSwitchToComputer();
  const close = () => dispatch({ type: "toggleAppSettings", open: false });
  const go = (next: SettingsPageId, nextAnchor?: string) => {
    setNarrowPage(true);
    if (next === target.page) setAnchor(nextAnchor ?? null);
    dispatch({ type: "toggleAppSettings", open: true, section: next });
    if (nextAnchor) window.setTimeout(() => setAnchor(nextAnchor), 0);
  };
  const openHit = (hit: SearchHit) => {
    const entry = hit.entry;
    if (entry.jump === "apps") { close(); dispatch({ type: "togglePlugins", open: true }); return; }
    if (entry.jump === "automations") { close(); dispatch({ type: "showRoutines", view: "list" }); return; }
    if (entry.jump === "shortcuts") { close(); dispatch({ type: "toggleShortcuts", open: true }); return; }
    if (entry.jump === "bot") { close(); return; }
    if (hit.elsewhere) { computer.open?.(); return; }
    lastHit.current = entry.id;
    go(entry.page, entry.anchor);
  };
  /** Clearing the search puts away an Advanced setting it showed in Simple. */
  const search = (next: string) => {
    lastHit.current = null;
    setQuery(next);
    if (next.trim() || ctx.advanced) return;
    if (!page.when(ctx)) dispatch({ type: "toggleAppSettings", open: true, section: "overview" });
    else if (anchor && needsAdvanced({ page: target.page, anchor }, ctx)) setAnchor(null);
  };
  /** Turning Advanced off on a page Simple doesn't show lands on the place's Overview; anywhere else it stays put. */
  const setAdvanced = (on: boolean) => {
    if (!on && !pageById(target.page).when({ ...ctx, advanced: false })) dispatch({ type: "toggleAppSettings", open: true, section: "overview" });
    setAdvancedMode(on);
  };

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const search = dialog?.querySelector<HTMLInputElement>("[data-settings-search]");
    if (search?.checkVisibility()) search.focus({ preventScroll: true });
    else dialog?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (!isTop() || !dialog || imeComposing(event)) return;
      if (event.defaultPrevented || [...dialog.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')].some((child) => child.getClientRects().length)) return;
      const field = dialog.querySelector<HTMLInputElement>("[data-settings-search]");
      const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
        || (document.activeElement as HTMLElement | null)?.isContentEditable;
      if (field && ((event.key === "/" && !typing) || (event.key.toLowerCase() === "f" && (event.metaKey || event.ctrlKey)))) {
        event.preventDefault();
        field.focus();
        field.select();
        return;
      }
      if (event.key === "Escape") {
        if (opensPopupNow(event.target)) return;
        event.preventDefault();
        if (field?.value && event.target instanceof Element && event.target.closest("nav")) {
          field.focus();
          field.select();
          return;
        }
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.tabIndex >= 0 && !element.closest("[hidden], [inert]") && element.checkVisibility());
      if (focusable.length === 0) { event.preventDefault(); dialog.focus(); return; }
      const first = focusable[0]!, last = focusable[focusable.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); previousFocus?.focus(); };
  }, [dispatch, isTop]);

  const shell: SettingsShell = { ctx, place, page: target.page, anchor, go, narrow, setSub, setHeaderAction };
  const missing = target.missing ? pageLabel(pageById(target.missing), place, ctx) : undefined;
  const showList = narrow && !narrowPage;
  const goBack = () => { if (sub) sub.onBack(); else setNarrowPage(false); };
  useBackLayer(1 + (narrow && !showList ? 1 : 0) + (sub ? 1 : 0), () => { if (sub || (narrow && !showList)) goBack(); else close(); });
  const backFull = sub ? sub.back : t("settings.title");
  const headTitle = sub ? sub.short ?? sub.title : pageLabel(page, place, ctx);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!(narrow || sub) || !dialog || !isTop() || dialog.contains(document.activeElement)) return;
    const selector = !narrow ? "[data-settings-sub-back]"
      : !showList ? "[data-settings-back]"
      : query.trim() && lastHit.current ? `[data-settings-hit="${CSS.escape(lastHit.current)}"], [data-settings-key-result="${CSS.escape(lastHit.current)}"]`
      : `[data-settings-page="${target.page}"]`;
    (dialog.querySelector<HTMLElement>(selector) ?? dialog).focus();
  }, [narrow, showList, query, target.page, isTop, sub]);
  const closeButton = (
    <button type="button" onClick={close} aria-label={t("settings.close")} title={`${t("settings.close")} (${shortcutLabel("close-panel")})`}
      className={cn("ui-icon-button z-20 size-8 shrink-0 justify-self-end cursor-pointer rounded-full text-ink-secondary hover:bg-menu-hover hover:text-ink", !narrow && "absolute end-3 top-3")}>
      <X size={16} aria-hidden="true" />
    </button>
  );

  return (
    <SettingsLook.Provider value={true}>
      <SettingsShellContext.Provider value={shell}>
        <div className={paged ? "absolute inset-0 z-40 flex flex-col bg-app" : "glass-popup-frame"} data-settings-sheet data-settings-paged={paged ? "" : undefined} data-settings-look="simple" style={{ ...glassPopupFrameStyle(capabilities.windowChrome), ["--settings-narrow-top" as string]: `calc(${glassPopupTopInset(capabilities.windowChrome) === GLASS_POPUP_GUTTER ? 12 : glassPopupTopInset(capabilities.windowChrome)}px + env(safe-area-inset-top, 0px))` }} onMouseDown={(event) => event.target === event.currentTarget && close()}>
          {!paged && <div aria-hidden="true" className="glass-scrim pointer-events-none absolute inset-0" />}
          <div ref={dialogRef} role="dialog" data-look="settings" aria-modal="true" aria-labelledby="app-settings-title" tabIndex={-1} style={{ outline: "none" }}
            data-settings-page-open={target.page} data-settings-advanced={ctx.advanced ? "" : undefined}
            className={cn("relative flex flex-col overflow-hidden text-ink", paged ? "min-h-0 flex-1" : "glass-surface glass-popup animate-pop-in")}>
            {paged
              ? <ToolPageHeader backLabel={t("settings.close")} onBack={close} besideSidebar={false}><h2 id="app-settings-title" className="text-[17px] font-semibold leading-6 text-ink">{t("settings.title")}</h2></ToolPageHeader>
              : <span id="app-settings-title" className="sr-only">{t("settings.title")}</span>}
            {narrow && (
              <div className="flex shrink-0 flex-col">
                <span aria-hidden="true" className="mx-auto mt-2 h-1 w-8 rounded-full bg-ink/15" />
                <div className="grid h-12 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(40px,1fr)] items-center gap-1 px-2">
                  {showList ? <h2 className="col-span-2 px-2 text-[17px] font-semibold leading-[22px] text-ink">{t("settings.title")}</h2> : (
                    <>
                      <button type="button" data-settings-back="" aria-label={sub?.back ?? t("settings.backTo")} title={backFull}
                        onClick={goBack}
                        className="flex h-10 min-w-0 max-w-[45vw] cursor-pointer items-center gap-0.5 justify-self-start rounded-full pe-2 ps-1 text-[13px] font-medium leading-5 text-ink-secondary hover:bg-menu-hover hover:text-ink touch:min-w-10">
                        <ChevronLeft size={16} aria-hidden="true" className="shrink-0 rtl:-scale-x-100" />
                        <span className="truncate max-[359px]:hidden">{backFull}</span>
                      </button>
                      <h2 className="min-w-0 truncate text-center text-[17px] font-semibold leading-[22px] tracking-[-0.01em] text-ink" title={headTitle}>{headTitle}</h2>
                    </>
                  )}
                  {closeButton}
                </div>
              </div>
            )}
            <div className="flex min-h-0 flex-1">
              {(!narrow || showList) && (
                <SettingsNav ctx={ctx} place={place} pages={pages} current={narrow ? null : target.page} query={query} hits={hits} narrow={narrow}
                  onQuery={search} onOpen={(next) => go(next)} onHit={openHit} keyHits={keyHits} onKey={openKey} onClose={close} onAdvanced={setAdvanced} />
              )}
              {(!narrow || !showList) && (
                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                  {!narrow && !paged && closeButton}
                  <div ref={scrollRef} data-settings-scroll data-settings-content=""
                    className={cn("settings-scroll min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]", narrow ? "pb-12" : "pb-12 ps-8 pe-16")}>
                    <div className={cn("flex max-w-[640px] flex-col", narrow && "max-w-none")}>
                      <SettingsPageHeader page={page} ctx={ctx} place={place} narrow={narrow} missing={missing} peek={!ctx.advanced && !page.when(ctx) && !anchor} sub={sub} action={headerAction} />
                      <div key={target.page} data-settings-page-body={target.page} className={cn("flex flex-col gap-6", narrow && "px-4")}>
                        <LicenseExpiryBanner config={config} />
                        <SeatLimitBanner enabled={place.kind === "server" && ctx.admin && !ctx.client} />
                        {page.owner === "place" && config === null
                          ? unreachable ? <SettingsUnreachable place={place.name} onRetry={() => void api<ConfigStatus>("/api/config").then((config) => dispatch({ type: "configStatus", config })).catch(() => {})} />
                            : <><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>
                          : <SettingsPageBody page={target.page} onShown={() => setArrived((n) => n + 1)} />}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </SettingsShellContext.Provider>
    </SettingsLook.Provider>
  );
}
