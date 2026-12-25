import { Users } from "lucide-react";

import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { closeRoomPanel, openRoomPanel, useRoomPanel } from "@/lib/room-panel";
import type { Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { TeamPerson } from "@/state/team-people";
import { PersonFace } from "../TeamOwner";
import { HEADER_PILL } from "./look";
import { TeamHeader } from "./TeamHeader";

/** A group's name over its chat; the team's own group is named after the team. */
export function useGroupTitle(group: Pick<Group, "name" | "defaultKind">): string {
  const team = useStoreSelector((state) => state.config?.team?.name);
  return group.defaultKind === "team" && team ? t("teamSettings.everyone", { team }) : groupDisplayName(group);
}

/** Over a group chat: its name, which opens its panel. */
export function GroupHeader({ group }: { group: Group }) {
  const open = useRoomPanel() === group.id, title = useGroupTitle(group), dispatch = useStoreDispatch();
  const show = (from: HTMLElement) => { dispatch({ type: "closeForkPanel" }); openRoomPanel(group.id, from); };
  return <TeamHeader>
    <button type="button" data-group-pill="" aria-haspopup="dialog" aria-expanded={open} aria-label={t("room.panel.openAria", { name: title })} className={HEADER_PILL}
      onClick={(event) => (open ? closeRoomPanel() : show(event.currentTarget))}>
      <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.08] text-ink-secondary"><Users size={14} /></span>
      <span dir="auto" className="truncate">{title}</span>
    </button>
  </TeamHeader>;
}

/** Over a conversation with a teammate: who they are, and nothing to open. */
export function PersonHeader({ person }: { person: TeamPerson }) {
  const name = person.name.trim() || person.email;
  return <TeamHeader>
    <h2 data-person-pill="" title={person.email} className="flex h-10 min-w-0 items-center gap-2 px-2 text-[15px] font-normal leading-5 text-ink">
      <PersonFace person={{ ...person, name }} size={24} />
      <span dir="auto" className="truncate">{name}</span>
    </h2>
  </TeamHeader>;
}
