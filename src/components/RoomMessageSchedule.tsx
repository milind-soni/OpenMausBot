import type { Bot, Group } from "@/state/store";
import { preferredRoomLead } from "@/lib/routine-room";
import { RoutineEditor } from "./RoutineCalendarPage";

export function RoomMessageSchedule({ group, members, bots, description, onClose, onSaved }: {
  group: Group;
  members: Bot[];
  bots: Bot[];
  description: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  return <RoutineEditor bots={bots} initialBotId={preferredRoomLead(group, bots)?.id ?? members[0]?.id} initialTarget="room-message" initialGroupId={group.id} initialDescription={description} plain onClose={onClose} onSavedRoutine={onSaved} />;
}
