import { ArrowUpRight, UserPlus } from "lucide-react";
import { openExternalLink, teamPeoplePage } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";

/** Where "Invite people" goes: the team's People page on the website, opened on its invite box, for the team's Owner
 * and Admins; null for its members and off a team. */
export function useTeamInviteLink(): string | null {
  const team = useStoreSelector((s) => s.config?.team);
  const admin = useTeamPeople()?.admin === true;
  return admin ? teamPeoplePage(team, "invite") : null;
}

/** The sidebar ＋'s Invite people, for whoever may invite. */
export function InvitePeopleMenuItem({ itemClass, onClose }: { itemClass: string; onClose(): void }) {
  const invite = useTeamInviteLink();
  if (!invite) return null;
  return (
    <button type="button" role="menuitem" data-plus-invite="" className={itemClass} onClick={() => { onClose(); void openExternalLink(invite); }}>
      <UserPlus size={16} aria-hidden="true" className="text-ink-secondary" />
      <span className="flex-1">{t("sidebar.invitePeople")}</span>
      <ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />
    </button>
  );
}
