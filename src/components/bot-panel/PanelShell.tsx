import { moveTab } from "@/lib/tab-list-keys";
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Settings, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot, BotSettingsSection } from "@/state/store";
import { PanelMoreMenu } from "@/components/ChatMoreMenu";
import { useCaptionChrome } from "../DesktopCapabilities";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { AllBotsButton } from "./AllBotsLibrary";
import { AvatarEditorCard } from "./AvatarEditorCard";
import { DetailsTab } from "./DetailsTab";
import { LibraryTab } from "./LibraryTab";
import { NewThreadButton } from "./Conversations";
import { PANEL_TABS, PAGES, TAB_LABEL, type PanelTab, type PanelTarget, type SettingPopupId, type SimplePageId } from "./page-registry";
import { PageBody, pageSurfaceCls } from "./pages";
import { linkTarget, usePanelLink, type PanelLink } from "./panel-link";
import { PanelHero } from "./PanelHero";
import { NewRoutineButton } from "./Routines";
import { headerIconButtonCls, PageHeader, PageIntro, roundButtonCls } from "./rows";

// A focused element that unmounts leaves focus on the body (HTML focus fixup), where the panel never sees Escape.
function useFocusKeptInPanel(rootRef: RefObject<HTMLDivElement | null>, page: SimplePageId | null) {
  const shown = useRef(page);
  useEffect(() => {
    if (shown.current === page) return;
    shown.current = page;
    const root = rootRef.current;
    if (!root || root.contains(document.activeElement)) return;
    root.querySelector<HTMLElement>(page === null ? "[data-panel-close]" : "[data-panel-back]")?.focus();
  }, [page, rootRef]);
}

function initialTarget(section: BotSettingsSection | null, link: PanelLink | null): PanelTarget {
  return section ? linkTarget(section, link) : { tab: "details" };
}

export function BotPanel({ bot, derived, linkedSection, onClose }: {
  bot: Bot;
  derived: ReturnType<typeof useBotSettingsDerived>;
  linkedSection: BotSettingsSection | null;
  onClose: () => void;
}) {
  const { dragProps } = useCaptionChrome();
  const link = usePanelLink();
  const [tab, setTab] = useState<PanelTab>(() => initialTarget(linkedSection, link).tab);
  const [stack, setStack] = useState<SimplePageId[]>(() => {
    const page = initialTarget(linkedSection, link).page;
    return page ? [page] : [];
  });
  const [anchor, setAnchor] = useState<string | null>(() => initialTarget(linkedSection, link).anchor ?? null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [popup, setPopup] = useState<SettingPopupId | null>(() => initialTarget(linkedSection, link).popup ?? null);
  const [addingRoutine, setAddingRoutine] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const page = stack.at(-1) ?? null;
  useFocusKeptInPanel(rootRef, page);

  const scrollTop = () => bodyRef.current?.scrollTo({ top: 0 });
  const go = (target: PanelTarget) => {
    setTab(target.tab);
    setStack(target.page ? [target.page] : []);
    setAnchor(target.anchor ?? null);
    setEditorOpen(false);
    setPopup(target.popup ?? null);
    setAddingRoutine(false);
    scrollTop();
  };
  const openTab = (next: PanelTab) => go({ tab: next });
  const openPage = (next: SimplePageId) => {
    setStack((current) => [...current, next]);
    setEditorOpen(false);
    setAddingRoutine(false);
    scrollTop();
  };
  const closeEditor = () => {
    setEditorOpen(false);
    // The card held focus: hand it back to the avatar that opened it, before the card goes, not to the page body.
    editorRef.current?.querySelector<HTMLElement>("[data-panel-avatar]")?.focus();
  };
  const back = () => {
    setStack((current) => current.slice(0, -1));
    setAddingRoutine(false);
    scrollTop();
  };

  // A new link re-runs this even when it names the section already linked, so a repeated link lands there again.
  useEffect(() => {
    if (linkedSection) go(linkTarget(linkedSection, link));
  }, [linkedSection, link]);

  useEffect(() => {
    if (!anchor) return;
    bodyRef.current?.querySelector(`[data-panel-card="${anchor}"]`)?.scrollIntoView({ block: "start" });
    setAnchor(null);
  }, [anchor, page, tab]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const target = event.target as Partial<Element> | null;
    const inDialog = typeof target?.closest === "function" ? target.closest('[role="dialog"], [role="alertdialog"]') : null;
    // A dialog of its own (one this panel opened, perhaps portaled) owns its Escape; the settings dialog this panel
    // sits in, and the avatar editor, do not.
    const ownDialog = inDialog && !inDialog.contains(event.currentTarget) && inDialog !== editorRef.current && !editorRef.current?.contains(inDialog);
    if (ownDialog) return;
    if (editorOpen) closeEditor();
    else if (stack.length > 0) back();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  // Bot settings is its own button beside ⋯, in the button style of the header it sits in; on its own page it hides.
  const moreMenu = (className: string, place: "home" | "page") => <>
    {page !== "settings" && (
      <button type="button" data-panel-gear onClick={() => go({ tab: "details", page: "settings" })} aria-label={t("botPanel.page.settings")} title={t("botPanel.page.settings")} className={className}>
        <Settings size={16} aria-hidden="true" className="pointer-events-none" />
      </button>
    )}
    <PanelMoreMenu bot={bot} className={className} place={place} />
  </>;
  const backLabel = stack.length > 1 ? t(PAGES[stack[stack.length - 2]!].title, { name: bot.name }) : t(TAB_LABEL[tab]);

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <div {...dragProps} className="flex h-[50px] shrink-0 items-start justify-start gap-2.5 px-[13px] pt-[13px]">
        {page === null ? <>
          {moreMenu(roundButtonCls, "home")}
          {/* The first page closes from its top end, the familiar corner; inner pages go back from their start instead. */}
          <button type="button" data-panel-close onClick={onClose} aria-label={t("botSettings.simple.close")} title={t("botSettings.simple.close")} className={cn(roundButtonCls, "ms-auto")}>
            <X size={16} aria-hidden="true" className="pointer-events-none" />
          </button>
        </> : (
          <PageHeader
            back={backLabel}
            title={t(PAGES[page].title, { name: bot.name })}
            onBack={back}
            action={<>
              {page === "threads" && <NewThreadButton bot={bot} className={headerIconButtonCls} iconSize={16} />}
              {page === "routines" && <NewRoutineButton onClick={() => setAddingRoutine(true)} />}
              {moreMenu(headerIconButtonCls, "page")}
            </>}
          />
        )}
      </div>

      <div ref={bodyRef} className="@container relative min-h-0 flex-1 overflow-y-auto px-4 pb-7">
        {page === null ? (
          <>
            <div className="relative mt-3.5" ref={editorRef}>
              <PanelHero
                bot={bot}
                activeState={derived.activeState}
                patch={derived.patch}
                editorOpen={editorOpen}
                onToggleEditor={() => setEditorOpen((open) => !open)}
              />
              {editorOpen && (
                <>
                  <div className="fixed inset-0 z-20" aria-hidden="true" data-panel-scrim onClick={closeEditor} />
                  <AvatarEditorCard bot={bot} activeState={derived.activeState} onPatch={derived.patch} onClose={closeEditor} />
                </>
              )}
            </div>
            <div
              role="tablist"
              onKeyDown={moveTab}
              aria-label={t("botSettings.simple.tabs")}
              className="sticky top-0 z-[1] -mx-4 mt-[15px] flex justify-center bg-app px-4 pb-2.5 pt-1 after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-3 after:bg-linear-to-b after:from-app after:to-transparent"
            >
              <div className="flex min-w-0 gap-0.5 rounded-full bg-ink/[0.05] p-[3px]">
              {PANEL_TABS.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  tabIndex={tab === id ? 0 : -1}
                  title={t(TAB_LABEL[id])}
                  data-panel-tab={id}
                  onClick={() => openTab(id)}
                  className={cn(
                    "h-[26px] min-w-0 shrink truncate rounded-full px-3 text-[13px] leading-[18px] transition-colors motion-reduce:transition-none",
                    tab === id ? "bg-ink/[0.1] font-medium text-ink" : "text-ink-secondary hover:text-ink",
                  )}
                >
                  {t(TAB_LABEL[id])}
                </button>
              ))}
              </div>
            </div>
            <div role="tabpanel">
              {tab === "details" && <DetailsTab bot={bot} derived={derived} onOpen={openPage} />}
              {tab === "library" && <><AllBotsButton /><LibraryTab bot={bot} /></>}
            </div>
          </>
        ) : (
          <div data-panel-page-view={page}>
            <span id="bot-settings-title" className="sr-only">{bot.name}</span>
            {PAGES[page].intro && <PageIntro>{t(PAGES[page].intro, { name: bot.name })}</PageIntro>}
            <div className={cn("pt-1.5", pageSurfaceCls)}>
              <PageBody
                page={page}
                bot={bot}
                derived={derived}
                popup={popup}
                onPopup={setPopup}
                addingRoutine={addingRoutine}
                onAddingRoutine={setAddingRoutine}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
