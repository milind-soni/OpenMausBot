import type { Bot, Group } from "@/state/store";
import { lazy } from "react";
import { preferredRoomLead } from "@/lib/routine-room";

const RoutineEditor = lazy(async () => ({ default: (await import("./RoutineCalendarPage")).RoutineEditor }));

export function RoomMessageSchedule({ group, members, bots, description, mentions, onClose, onSaved }: {
  group: Group;
  members: Bot[];
  bots: Bot[];
  description: string;
  mentions?: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  return <RoutineEditor bots={bots} initialBotId={preferredRoomLead(group, bots)?.id ?? members[0]?.id} initialTarget="room-message" initialGroupId={group.id} initialDescription={description} initialMentions={mentions} plain onClose={onClose} onSavedRoutine={onSaved} />;
}
