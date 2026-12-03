import { useState, type ReactNode } from "react";
import { Lock, UserRound, Users } from "lucide-react";
import { t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";

const SEEN_KEY = (teamId: string) => `omb.team-private-chats.${teamId}`;

/** Whether this team's sentence is still to be said here; saying it marks it said, so it shows in one private chat only. */
export function teamPrivateChatsLineDue(teamId: string, storage: Pick<Storage, "getItem" | "setItem"> | null): boolean {
  if (!storage) return true;
  try {
    if (storage.getItem(SEEN_KEY(teamId))) return false;
    storage.setItem(SEEN_KEY(teamId), String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

/** The team's welcome said it: the first private chat doesn't say it again. */
export function markTeamPrivateChatsLineSaid(teamId: string, storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  try { if (storage && !storage.getItem(SEEN_KEY(teamId))) storage.setItem(SEEN_KEY(teamId), String(Date.now())); } catch {}
}

/** In every private chat with a team's bot, beside its name: who can see it. */
export function TeamPrivateHeader() {
  return <ChatHeadAudience icon={<Lock size={12} aria-hidden="true" className="shrink-0" />} label={t("team.privateHeader")} data-chathead-private="" />;
}

/** The department name to show in a shared chat's audience label, only when the bot is shared via its department. */
export function sharedDepartmentName(bot?: { departmentShared?: boolean; section?: string } | null): string | undefined {
  return bot?.departmentShared ? bot.section?.trim() || undefined : undefined;
}

/** Who can read a team bot's shared chats (its main chat, a routine's report, a conversation its person shared); `sharedWith`
 * the one other person a conversation shared with one person is read by, `department` the department whose people
 * share the bot, and `plusPeople` whether individual people outside that department were also added. */
export function sharedChatAudience(team: string, onlyPeopleAdded?: boolean, sharedWith?: string, department?: string, plusPeople?: boolean): string {
  if (sharedWith !== undefined) return t("teamSide.sharedWith", { name: sharedWith });
  if (onlyPeopleAdded && department) {
    return plusPeople
      ? t("team.sharedHeaderDepartmentAndPeople", { department })
      : t("team.sharedHeaderDepartment", { department });
  }
  return onlyPeopleAdded ? t("team.sharedHeaderPeople") : t("team.sharedHeader", { team });
}

export function TeamSharedHeader({ team, onlyPeopleAdded, sharedWith, department, plusPeople }: { team: { name: string }; onlyPeopleAdded?: boolean; sharedWith?: string; department?: string; plusPeople?: boolean }) {
  return <ChatHeadAudience icon={<Users size={12} aria-hidden="true" className="shrink-0" />} label={sharedChatAudience(team.name, onlyPeopleAdded, sharedWith, department, plusPeople)} data-chathead-shared="" />;
}

/** On a narrow header only the icon shows, so the bot's name keeps its room. */
function ChatHeadAudience({ icon, label, ...data }: { icon: ReactNode; label: string } & Record<`data-${string}`, string>) {
  return <span {...data} title={label} className="flex min-w-0 items-center gap-1 text-[12px] text-ink-secondary">
    {icon}<span className="truncate @max-[30rem]/chathead:sr-only">{label}</span>
  </span>;
}

/** In a member's own MausBot's chats: that member's helper, which other members never see. */
export function TeamOwnHelperHeader() {
  return <ChatHeadAudience icon={<UserRound size={12} aria-hidden="true" className="shrink-0" />} label={t("team.ownHelperHeader")} data-chathead-own-helper="" />;
}

/** Above the first private chat with any of the team's bots on this device, once: the same thing as a sentence. */
export function TeamPrivateFirstLine({ team }: { team: { id: string; name: string } }) {
  const [due] = useState(() => teamPrivateChatsLineDue(team.id, typeof localStorage === "undefined" ? null : localStorage));
  if (!due) return null;
  return <p role="status" data-team-private-chats className="mx-5 mb-2 text-[13px] text-ink-secondary">{t("team.privateChats", { team: team.name })}</p>;
}

/** Beside a team's group chat's name: everyone in it reads it, said once, in its tooltip. */
export function RoomAudienceMark() {
  const team = useStoreSelector((state) => Boolean(state.config?.team));
  if (!team) return null;
  const label = t("teamSide.groupAudience");
  return <span data-room-audience title={label} className="flex shrink-0 text-ink-tertiary">
    <Users size={13} aria-hidden="true" /><span className="sr-only">{label}</span>
  </span>;
}
