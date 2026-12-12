import { Search } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

import { t } from "@/lib/i18n";

import { SidebarConnectApps } from "./SidebarConnectApps";
import { SidebarPlaceStatus, useSimplePlace } from "./SidebarFooter";
import { SidebarInboxButton } from "./SidebarInboxRow";
import { SidebarProfileMenu, useSimpleAccount, type ArchivedBots } from "./SidebarProfileMenu";
import { SIMPLE_TOP_BUTTON } from "./SidebarSimpleTop";
import { UpdateIndicator } from "./UpdateIndicator";

export function SidebarRailSeparator() {
  return <div aria-hidden="true" data-sidebar-rail-separator="" className="mx-auto my-1.5 h-px w-8 shrink-0 bg-hairline/70" />;
}

/** The top of Simple's collapsed rail: Inbox, Search and New, stacked. */
export function SidebarRailTop({ onSearch, plus, running, style }: { onSearch: () => void; plus: ReactNode; running: boolean; style?: CSSProperties }) {
  return (
    <div data-sidebar-rail-top className="flex flex-col items-center gap-1 pt-1" style={style}>
      <SidebarInboxButton className={SIMPLE_TOP_BUTTON} iconSize={16} running={running} />
      <button type="button" onClick={onSearch} aria-label={t("sidebar.searchAria")} title={t("sidebar.searchAria")} className={SIMPLE_TOP_BUTTON}>
        <Search size={16} aria-hidden="true" />
      </button>
      <div className="relative flex">{plus}</div>
    </div>
  );
}

export function SimpleRailFooter({ owner = null, archived }: {
  owner?: string | null;
  archived?: ArchivedBots;
}) {
  const place = useSimplePlace();
  const account = useSimpleAccount(place, owner, archived);
  return (
    <div data-sidebar-rail-footer="" className="relative flex flex-col items-center gap-2 px-2 pb-4 pt-2">
      <SidebarConnectApps circle />
      <UpdateIndicator />
      <SidebarProfileMenu iconOnly rail simple={account} />
      <SidebarPlaceStatus place={place} className="absolute bottom-3 left-full z-40 ml-2 w-56 rounded-md bg-menu px-2 py-1 text-[12px] leading-4 shadow-lg" />
    </div>
  );
}
