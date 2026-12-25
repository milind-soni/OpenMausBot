import { t } from "@/lib/i18n";
import { TeamHeader } from "./TeamHeader";

/** The apps and MCP servers bots can use: the person's own, and the team's. */
export function AppsPage() {
  return (
    <main data-apps-page="" aria-label={t("sidebar.nav.apps")} className="flex min-w-0 flex-1 flex-col bg-app text-ink">
      <TeamHeader><h1 className="truncate text-[15px] leading-5">{t("sidebar.nav.apps")}</h1></TeamHeader>
    </main>
  );
}
