import { MeetingVoices } from "./MeetingVoices";
import { useOnCall } from "@/lib/call";
import { groupDisplayName } from "@/lib/group-name";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { track } from "@/lib/analytics";
import type { Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { BotPickerList } from "./BotPickerList";
import { RoomFarMembers, farMembersOf } from "./RoomFarMembers";
import { nextMemberIds } from "@/lib/room-members";
import { t } from "@/lib/i18n";

export function ManageMembersPanel({
  group,
  onClose,
  triggerRef,
}: {
  group: Group;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const [voicesOpen, setVoicesOpen] = useState(false);
  const system = useStoreSelector(s => s.config?.tts?.provider === "system" && !s.config.cloudHome);
  const onCall = useOnCall();
  const storeBots = useStoreSelector((s) => s.bots);
  const dispatch = useStoreDispatch();
  const [picked, setPicked] = useState<Set<string>>(() => new Set(group.memberIds));
  const [saveError, setSaveError] = useState<string | null>(null);
  const openedMemberIds = useRef([...group.memberIds]);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Archived bots stay listed while still members, or a room could keep a member you cannot remove.
  const bots = useMemo(
    () => storeBots.filter((b) => !b.hidden || group.memberIds.includes(b.id)),
    [storeBots, group.memberIds],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = () =>
      [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (element) => !element.hasAttribute("hidden"),
      );
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusable();
      if (!controls.length) return event.preventDefault();
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", onKey);
    return () => {
      dialog.removeEventListener("keydown", onKey);
      triggerRef.current?.focus();
    };
  }, [onClose, triggerRef]);

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const memberIds = nextMemberIds(
    group.memberIds,
    picked,
    bots.map((b) => b.id),
  );
  const changed = memberIds.length !== group.memberIds.length || memberIds.some((id, i) => id !== group.memberIds[i]);

  const save = () => {
    if (!memberIds.length) return;
    const opened = openedMemberIds.current;
    const rosterChanged =
      opened.length !== group.memberIds.length || opened.some((id, index) => id !== group.memberIds[index]);
    if (rosterChanged) {
      setSaveError(t("room.members.changed"));
      return;
    }
    if (changed) {
      dispatch({ type: "patchGroup", groupId: group.id, patch: { memberIds } });
      track("room_members_changed", {
        members: memberIds.length,
        added: memberIds.filter((id) => !group.memberIds.includes(id)).length,
        removed: group.memberIds.filter((id) => !memberIds.includes(id)).length,
      });
    }
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("room.members.dialogLabel", { name: groupDisplayName(group) })}
        className="w-[340px] rounded-2xl border border-hairline/50 bg-card p-4 shadow-2xl"
      >
        <div className="mb-1 text-[15px] font-semibold text-ink">{t("room.members.title")}</div>
        <div className="mb-3 truncate text-[13px] text-ink-secondary">{groupDisplayName(group)}</div>
        {system && !onCall && globalThis.window?.ogb?.platform === "darwin" &&
          <button type="button" className="mb-3 rounded-lg bg-raised px-3 py-2 text-sm font-medium text-ink" onClick={() => setVoicesOpen(true)}>{t("call.group.voices")}</button>}
        {voicesOpen && <MeetingVoices enabled members={bots.filter(b => group.memberIds.includes(b.id) && !b.hidden)}
          onClose={() => setVoicesOpen(false)} onStart={() => setVoicesOpen(false)} />}
        <BotPickerList bots={bots} picked={picked} onToggle={toggle} emptyHint={t("room.members.emptyHint")} />
        <RoomFarMembers members={farMembersOf(group)} picked={picked} onToggle={toggle} />
        {!memberIds.length && <div className="mt-2 text-[12px] text-ink-secondary">{t("room.members.needOne")}</div>}
        {saveError && (
          <div role="alert" className="mt-2 text-[12px] text-danger">
            {saveError}
          </div>
        )}
        <div className="mt-3 flex gap-2">
          <button
            onClick={onClose}
            className="flex-1 rounded-lg bg-raised py-2 text-[14px] font-medium text-ink hover:brightness-110"
          >
            {t("common.cancel")}
          </button>
          <button
            onClick={save}
            disabled={!memberIds.length}
            className="flex-1 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:brightness-110 disabled:opacity-40"
          >
            {!memberIds.length ? t("common.save") : memberIds.length === 1 ? t("room.members.saveOne") : t("room.members.saveMany", { count: memberIds.length })}
          </button>
        </div>
      </div>
    </div>
  );
}
