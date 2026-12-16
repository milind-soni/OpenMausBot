import { useEffect, useRef, useState } from "react";
import { track } from "@/lib/analytics";
import { jevRoomRoutingOn } from "@/lib/group-routing";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import { newRoomName, newRoomResponder, ROOM_NAME_MAX } from "../../shared/new-room";
import { BotPickerList } from "./BotPickerList";

/** Sidebar → New group chat: pick the bots and start chatting. */
export function NewRoomPanel({ onClose }: { onClose: () => void }) {
  const storeBots = useStoreSelector((state) => state.bots);
  const store = useStoreRef();
  const team = useStoreSelector(state => Boolean(state.config?.team));
  const [topic, setTopic] = useState("");
  const [quiet, setQuiet] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const dialogRef = useRef<HTMLDivElement>(null);
  const bots = storeBots.filter(b => !b.hidden && !(team && (b.defaultBot?.person || b.yourAccess === "view")));
  useModalDialog(dialogRef, onClose);
  useEffect(() => dialogRef.current?.querySelector<HTMLButtonElement>("button[role=checkbox]")?.focus(), []);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const peopleOnly = team && picked.size === 0;
  const create = () => {
    const members = [...picked].flatMap((id) => bots.filter((bot) => bot.id === id));
    if (peopleOnly ? !topic.trim() : !members.length) return;
    const memberIds = members.map((bot) => bot.id);
    const sections = new Set(members.map((bot) => bot.section?.trim() ?? ""));
    const section = sections.size === 1 ? [...sections][0] || undefined : undefined;
    const current = store.state();
    store.dispatch({
      type: "createGroup",
      memberIds,
      ...(peopleOnly ? { peopleOnly: true } : {}),
      name: (team && topic.trim()) || newRoomName(members.map((bot) => bot.name), current.groups.map((group) => group.name)),
      section,
      setup: { bulletin: "", defaultResponder: team && (quiet || peopleOnly) ? { kind: "mentions" } : newRoomResponder(memberIds, jevRoomRoutingOn(current.config)) },
    });
    track("room_created", { members: memberIds.length, context: Boolean(section) });
    onClose();
  };
  return (
    <div
      className="ui-scrim fixed inset-0 z-40 flex items-center justify-center px-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="new-room-title"
        className="ui-modal max-h-[calc(100dvh-2rem)] w-[360px] max-w-full overflow-y-auto p-4 outline-none">
        <div id="new-room-title" className="mb-3 text-[15px] font-semibold text-ink">{t("sidebar.newChannel.title")}</div>
        {team && <label className="mb-3 block text-[13px] font-medium text-ink-secondary">
          {t("sidebar.newChannel.name")}
          <input type="text" maxLength={ROOM_NAME_MAX} value={topic} onChange={e => setTopic(e.target.value)}
            placeholder={t("sidebar.newChannel.topic")}
            className="mt-1 block w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-[14px] font-normal text-ink outline-none focus:border-focus" />
        </label>}
        {team && <p className="mb-1 text-[13px] font-medium text-ink-secondary">{t("sidebar.newChannel.choose")}</p>}
        <BotPickerList
          bots={bots}
          picked={picked}
          onToggle={toggle}
          emptyHint={t(team ? "sidebar.newChannel.noShared" : "sidebar.newChannel.emptyHint")}
        />
        {peopleOnly && <p className="mt-2 text-[13px] text-ink-secondary">{t("sidebar.newChannel.peopleScope")}</p>}
        {team && picked.size > 0 && <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-2 border-t border-hairline pt-2 text-[14px] text-ink">
          <input type="checkbox" checked={quiet} onChange={event => setQuiet(event.target.checked)} className="size-4 accent-accent" />
          {t("sidebar.newChannel.quiet")}
        </label>}
        <button
          onClick={create}
          disabled={peopleOnly ? !topic.trim() : !bots.some(bot => picked.has(bot.id))}
          className="mt-3 w-full rounded-lg bg-accent py-2 text-[14px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40"
        >
          {picked.size === 0
            ? t(peopleOnly ? "sidebar.newChannel.people" : "sidebar.newChannel.create")
            : picked.size === 1
              ? t("sidebar.newChannel.createOne")
              : t("sidebar.newChannel.createMany", { count: picked.size })}
        </button>
      </div>
    </div>
  );
}
