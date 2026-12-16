import { ArrowUpRight, Bot, Settings, UserPlus } from "lucide-react";
import { openExternalLink, teamPeoplePage } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { closeInbox } from "@/state/inbox";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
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

export function TeamMenuActions({ itemClass, onClose, onNavigate }: { itemClass: string; onClose(): void; onNavigate?(): void }) {
  const team = useStoreSelector(s => s.config?.team);
  const people = useTeamPeople();
  const dispatch = useStoreDispatch();
  if (!team) return null;
  const leave = () => { onClose(); onNavigate?.(); closeInbox(); };
  return <>
    <button type="button" role="menuitem" data-plus-bots="" className={itemClass} onClick={() => {
      leave();
      dispatch({ type: "showTeamBots" });
    }}>
      <Bot size={16} aria-hidden="true" className="text-ink-secondary" />{t("sidebar.browseTeamBots")}
    </button>
    <InvitePeopleMenuItem itemClass={itemClass} onClose={onClose} />
    {people?.admin && <button type="button" role="menuitem" data-plus-manage="" className={itemClass} onClick={() => {
      leave();
      dispatch({ type: "toggleAppSettings", open: true, section: "people" });
    }}>
      <Settings size={16} aria-hidden="true" className="text-ink-secondary" />{t("home.admin")}
    </button>}
  </>;
}
