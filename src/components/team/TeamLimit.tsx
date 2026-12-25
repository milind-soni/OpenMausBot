import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useTeamLimit } from "@/lib/team-limit";
import { openTeamPage } from "@/lib/team-page";
import { useStoreDispatch } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { COMPOSER_LINE, HEADER_BUTTON } from "./look";

export function TeamLimit({ className = COMPOSER_LINE, onRaise }: { className?: string; onRaise?: () => void }) {
  const limit = useTeamLimit(), admin = useTeamPeople()?.admin === true, dispatch = useStoreDispatch();
  return limit && (
    <div data-team-limit-line="" className={className}>
      <p className={cn("min-w-0 flex-1 py-1", !admin && "pe-3")}>{admin ? limit : `${limit} ${t("teamChat.limitAdmin")}`}</p>
      {admin && <button type="button" onClick={() => { onRaise?.(); openTeamPage(dispatch, "spending"); }} className={HEADER_BUTTON}>{t("teamChat.limitRaise")}</button>}
    </div>
  );
}
