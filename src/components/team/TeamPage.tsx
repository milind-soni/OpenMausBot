import { t } from "@/lib/i18n";
import { TeamHeader } from "./TeamHeader";

/** For the team's Owner and Admins: its people, what they can use and what they spend. */
export function TeamPage() {
  return (
    <main data-team-page="" aria-label={t("teamHome.title")} className="flex min-w-0 flex-1 flex-col bg-app text-ink">
      <TeamHeader><h1 className="truncate text-[15px] leading-5">{t("teamHome.title")}</h1></TeamHeader>
    </main>
  );
}
