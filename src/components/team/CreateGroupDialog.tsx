import { useEffect, useRef, useState } from "react";

import { track } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ROOM_NAME_MAX } from "../../../shared/new-room";
import { BotChoices, groupableBots, toggled } from "./BotChoices";
import { groupReaders } from "./group-intro";
import { FIELD, FIELD_LABEL } from "./look";
import { Sheet } from "./Sheet";

/** A new group chat: its name and the bots in it. */
export function CreateGroupDialog({ onClose }: { onClose: () => void }) {
  const all = useStoreSelector((state) => state.bots);
  const team = useStoreSelector((state) => state.config?.team?.name) ?? "";
  const dispatch = useStoreDispatch();
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const bots = groupableBots(all), chosen = bots.filter((bot) => picked.has(bot.id));

  const create = async () => {
    setBusy(true);
    setProblem(null);
    const memberIds = [...picked].filter((id) => chosen.some((bot) => bot.id === id));
    try {
      const { group } = await api("/api/groups", { method: "POST", body: JSON.stringify({
        memberIds, name: name.trim() || undefined, setup: { bulletin: "", defaultResponder: { kind: "mentions" } }, ...(memberIds.length ? {} : { peopleOnly: true }),
      }) });
      track("room_created", { members: memberIds.length, context: false });
      onClose();
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
    } catch (cause) {
      setBusy(false);
      setProblem(t(cause instanceof ApiError && cause.status === 400 && memberIds.length > 1 ? "room.create.apart" : "room.create.failed"));
    }
  };
  return (
    <Sheet title={t("sidebar.newChannel.title")} onClose={onClose} data={{ "data-create-group": "" }}
      action={{ label: t(busy ? "newBot.kind.creating" : "newBot.kind.create"), disabled: busy || !(name.trim() || chosen.length), onPress: () => void create() }}>
      <label className="block">
        <span className={cn(FIELD_LABEL, "block")}>{t("sidebar.newChannel.name")}</span>
        <input ref={input} value={name} maxLength={ROOM_NAME_MAX} placeholder={t("sidebar.newChannel.topic")} autoComplete="off"
          onChange={(event) => setName(event.target.value)} className={cn(FIELD, "mt-1")} />
      </label>
      {bots.length > 0 && <div role="group" aria-labelledby="new-group-bots" className="mt-4">
        <p id="new-group-bots" className={cn(FIELD_LABEL, "mb-1")}>{t("room.bots")}</p>
        <BotChoices bots={bots} picked={picked} onToggle={(id) => { setProblem(null); setPicked(toggled(picked, id)); }} />
      </div>}
      <p role={problem ? "alert" : undefined} data-group-readers="" className={cn("-mb-2.5 mt-3.5 text-pretty text-center text-[13px] leading-5", problem ? "text-danger" : "text-ink-tertiary")}>
        {problem ?? (chosen.length ? groupReaders(chosen, team) : t("room.readers.peopleOnly", { team }))}
      </p>
    </Sheet>
  );
}
