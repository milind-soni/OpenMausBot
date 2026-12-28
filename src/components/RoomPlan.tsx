import { useState } from "react";
import { ClipboardList } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Group } from "@/state/store";
import { PlanPage } from "./room-panel/PlanPage";

export function RoomPlan({ group }: { group: Group }) {
  const [open, setOpen] = useState(false);
  if (group.dm) return null;
  return (
    <div className="w-full px-5" data-room-plan-strip="">
      <button
        type="button"
        data-room-plan-toggle=""
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
        className={cn("mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-raised/40")}
      >
        <ClipboardList size={12} className="shrink-0 text-ink-secondary" aria-hidden="true" />
        <span className="truncate text-[13px] text-ink-secondary">{t("room.panel.plan")}</span>
      </button>
      {open && <div className="mb-2"><PlanPage groupId={group.id} /></div>}
    </div>
  );
}
