import { useEffect, useState } from "react";
import { CircleAlert } from "lucide-react";

import { isPlaceId } from "@/lib/place-chat";
import { fetchMemoryCapacity, memoryLimitLabel, readMemoryCapacityLoad, subscribeMemoryCapacity, type MemoryCapacityLoad } from "@/lib/memory";
import { useActiveLocale } from "@/lib/use-active-locale";

export function useMemoryLimitLabel(botId: string, busy: boolean, settingsOpen: boolean): string | null {
  const [forBot, setForBot] = useState(botId);
  useActiveLocale();
  const [index, setIndex] = useState<MemoryCapacityLoad | null>(null);
  if (forBot !== botId) {
    setForBot(botId);
    setIndex(null);
  }
  useEffect(() => {
    if (!botId || isPlaceId(botId)) return;
    let live = true;
    let capacityPublished = false;
    const unsubscribe = subscribeMemoryCapacity((changedBotId, capacity) => {
      if (live && changedBotId === botId) {
        capacityPublished = true;
        setIndex(capacity);
      }
    });
    fetchMemoryCapacity(botId).then((capacity) => {
      if (live && !capacityPublished) setIndex(readMemoryCapacityLoad(capacity?.index));
    }).catch(() => {
      if (live && !capacityPublished) setIndex(null);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [botId, busy, settingsOpen]);
  return index ? memoryLimitLabel(index) : null;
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
    <button type="button" data-memory-limit title={label} aria-label={label} onClick={onOpen} className="flex size-9 shrink-0 items-center justify-center rounded-full text-danger touch:size-11">
      {icon}
    </button>
  );
}
