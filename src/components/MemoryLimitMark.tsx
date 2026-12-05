import { useEffect, useState } from "react";
import { CircleAlert } from "lucide-react";

import { isPlaceId } from "@/lib/place-chat";
import { fetchMemoryOverview, memoryLimitLabel } from "@/lib/memory";

export function useMemoryLimitLabel(botId: string, busy: boolean, settingsOpen: boolean): string | null {
  const [forBot, setForBot] = useState(botId);
  const [label, setLabel] = useState<string | null>(null);
  if (forBot !== botId) {
    setForBot(botId);
    setLabel(null);
  }
  useEffect(() => {
    if (!botId || isPlaceId(botId)) return;
    let live = true;
    fetchMemoryOverview(botId).then((overview) => {
      if (live) setLabel(memoryLimitLabel(overview.index));
    }).catch(() => {
      if (live) setLabel(null);
    });
    return () => {
      live = false;
    };
  }, [botId, busy, settingsOpen]);
  return label;
}

export function MemoryLimitMark({ label, onOpen }: { label: string; onOpen?: () => void }) {
  const icon = <CircleAlert size={14} aria-hidden="true" />;
  if (!onOpen) {
    return (
      <span data-memory-limit role="img" title={label} aria-label={label} className="flex shrink-0 text-danger">
        {icon}
      </span>
    );
  }
  return (
    <button type="button" data-memory-limit title={label} aria-label={label} onClick={onOpen} className="flex shrink-0 rounded-full text-danger">
      {icon}
    </button>
  );
}
