import { MessagesSquare } from "lucide-react";
import { cn } from "@/lib/cn";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { openRoomRow } from "@/lib/last-room-thread";
import type { Group } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { ELEVATED_OPEN } from "./elevated";
import { SIMPLE_DESK_BUTTON } from "./SidebarSimpleTop";

/** "Everyone" at the top of Simple's sidebar on a computer, in place of its row in the list. `onOpen` is what a click
 * does for the group nobody opened yet (DefaultGroupRow). */
export function SidebarEveryoneButton({ group, viewerEmail, onMenu, onOpen }: {
  group: Group;
  viewerEmail?: string | null;
  onMenu: (menu: { groupId: string; x: number; y: number }) => void;
  onOpen?: (newThread: boolean) => void;
}) {
  const store = useStoreRef();
  const selected = useStoreSelector((state) => state.activeView === "chat" && state.selectedId === group.id);
  const name = groupDisplayName(group), label = group.unread ? `${name}, ${t("task.unread")}` : name;
  return (
    <button type="button" data-sidebar-everyone={group.id} aria-label={label} title={label} aria-pressed={selected}
      onClick={() => (onOpen ? onOpen(false) : openRoomRow(store.dispatch, group, store.state(), viewerEmail))}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!onOpen) onMenu({ groupId: group.id, x: event.clientX, y: event.clientY });
      }}
      className={cn("relative", SIMPLE_DESK_BUTTON, selected && ELEVATED_OPEN)}>
      <MessagesSquare size={16} aria-hidden="true" />
      {group.unread && <span aria-hidden="true" data-everyone-unread="" className="absolute end-0 top-0 size-2 rounded-full bg-accent" />}
    </button>
  );
}
