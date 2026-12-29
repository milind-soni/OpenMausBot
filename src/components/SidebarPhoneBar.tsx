import { useRef } from "react";
import { Blocks, FolderOpen, Hamburger, LayoutGrid, Rocket, Search, Sparkles, UsersRound, X, Zap } from "lucide-react";

import { useCloudFilesReady } from "@/lib/cloud-files";
import { imeComposing } from "@/lib/send-key";
import { t } from "@/lib/i18n";
import { useFeature } from "@/lib/use-feature";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { CloudRoomCard } from "./CloudRoomCard";
import { CloudUsageCard } from "./CloudUsageMeter";
import { useAutomationsNeedYou } from "./SidebarFooterNav";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { UpdateIndicator } from "./UpdateIndicator";

/** The phone's bottom bar: a round button for the tools that are rows in the desktop sidebar, and a search pill. */
export function SidebarPhoneBar({ query, onQuery }: { query: string; onQuery: (query: string) => void }) {
  const { activeView, finderOpen, pluginsOpen } = useStoreSelector((state) => ({ activeView: state.activeView, finderOpen: Boolean(state.skillsFinder), pluginsOpen: state.pluginsOpen }), sameFields);
  const dispatch = useStoreDispatch();
  const input = useRef<HTMLInputElement>(null);
  const automationsNeedYou = useAutomationsNeedYou();
  const filesReady = useCloudFilesReady();
  const skillBurger = useFeature("skillBurger");
  const items: SidebarMenuItem[] = [
    {
      key: "automations",
      label: t("sidebar.nav.automations"),
      icon: <Zap size={18} />,
      active: activeView === "routines",
      attention: automationsNeedYou,
      onSelect: () => dispatch({ type: "showRoutines", view: "list" }),
    },
    {
      key: "skills",
      label: t("sidebar.nav.skills"),
      icon: <Sparkles size={18} />,
      active: finderOpen,
      onSelect: () => dispatch({ type: "showSkills" }),
    },
    {
      key: "team-map",
      label: t("sidebar.nav.teamMap"),
      icon: <UsersRound size={18} />,
      active: activeView === "team-map",
      onSelect: () => dispatch({ type: "showTeamMap" }),
    },
    ...(filesReady ? [{
      key: "files",
      label: t("sidebar.nav.files"),
      icon: <FolderOpen size={18} />,
      active: activeView === "files",
      onSelect: () => dispatch({ type: "showFiles" }),
    }] : []),
    {
      key: "published-apps",
      label: t("sidebar.nav.publishedApps"),
      icon: <Rocket size={18} />,
      active: activeView === "published-apps",
      onSelect: () => dispatch({ type: "showPublishedApps" }),
    },
    {
      key: "apps",
      label: t("sidebar.nav.apps"),
      icon: <Blocks size={18} />,
      active: pluginsOpen,
      onSelect: () => dispatch({ type: "togglePlugins", open: true }),
    },
    ...(skillBurger ? [{
      key: "skill-burgers",
      label: t("skillBurger.list.title"),
      icon: <Hamburger size={18} />,
      active: activeView === "skill-burgers",
      onSelect: () => dispatch({ type: "showSkillBurgers" }),
    }] : []),
  ];
  return (
    <div data-sidebar-phone-bar className="px-3 pb-3 pt-1">
      <CloudRoomCard />
      <CloudUsageCard />
      <div className="flex items-center gap-2 not-first:mt-2">
        <SidebarPopoverMenu
          items={items}
          ariaLabel={t("sidebar.tools")}
          triggerClassName="shrink-0 rounded-full"
          triggerTitle={t("sidebar.tools")}
          renderTrigger={({ open }) => (
            <span className={`relative flex size-11 items-center justify-center rounded-full border border-hairline text-ink ${open ? "bg-raised" : "bg-card"}`}>
              <LayoutGrid size={19} aria-hidden="true" />
              {automationsNeedYou && <span aria-hidden className="absolute right-1 top-1 size-2.5 rounded-full bg-danger ring-2 ring-app" />}
            </span>
          )}
        />
        <div className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full border border-hairline bg-card ps-3 pe-0.5 text-ink-secondary focus-within:border-focus">
          <Search size={17} aria-hidden="true" className="shrink-0" />
          <input
            ref={input}
            data-sidebar-search=""
            dir={query ? "auto" : undefined}
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query) return;
              event.stopPropagation();
              if (imeComposing(event.nativeEvent)) return;
              event.preventDefault();
              onQuery("");
            }}
            placeholder={t("sidebar.search")}
            aria-label={t("sidebar.searchAria")}
            enterKeyHint="search"
            className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          {query !== "" && (
            <button
              type="button"
              onClick={() => { onQuery(""); input.current?.focus(); }}
              aria-label={t("sidebar.searchClear")}
              className="flex size-10 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
          <UpdateIndicator />
        </div>
      </div>
    </div>
  );
}
