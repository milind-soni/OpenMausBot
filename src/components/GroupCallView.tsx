import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "@/lib/i18n";
import { onHelper, speechBridge, speechCapabilities } from "@/lib/speech";
import { groupDisplayName } from "@/lib/group-name";
import { useCallThread, useOnCall } from "@/lib/call";
import { startMeeting } from "@/lib/meeting";
import { useStoreSelector } from "@/state/store-select";
import { useStoreRef } from "@/state/store-ref";
import { track } from "@/lib/analytics";
import type { Bot, Group } from "@/state/store";
import { CallTargetButton, type CallButtonPlacement } from "./CallView";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { MeetingJevTip } from "./MeetingDecisions";

import { GroupCall } from "./lazy-views";
import { turnsCallKey } from "./TurnsCallGuard";

const ACCESS_NEEDED = {
  mic: "call.group.allowMic", speech: "call.group.allowSpeech", dictation: "call.group.allowDictation", error: "call.turns.micFailed",
} as const;

function AccessDialog({ label, onCancel, children }: { label: string; onCancel(): void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => { el.close(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} aria-label={label} onCancel={(event) => { event.preventDefault(); onCancel(); }}
      className="m-auto w-[min(384px,94vw)] rounded-2xl bg-app p-5 text-sm text-ink shadow-xl backdrop:bg-black/30">
      {children}
    </dialog>, document.body);
}

/** `fill` (Simple composer): a round button in that colour, with its glyph in `ink`. */
export function GroupCallButton({ group, members, placement, fill, ink }: { group: Group; members: Bot[]; placement?: CallButtonPlacement; fill?: string; ink?: string }) {
  const { capabilities, ready } = useDesktopCapabilities();
  const store = useStoreRef();
  const [checking, setChecking] = useState(false);
  const [blocked, setBlocked] = useState<keyof typeof ACCESS_NEEDED | null>(null);
  const request = useRef(0);
  const check = async (previous: typeof blocked = null) => {
    const bridge = window.ogb;
    if (!bridge?.meetingAccess || bridge.platform !== "darwin" || !onHelper(speechBridge(store.state().config))) {
      return startMeeting(group, store);
    }
    const mine = ++request.current;
    setChecking(true);
    setBlocked(null);
    const answer = await bridge.meetingAccess().catch(() => null);
    if (mine !== request.current) return;
    setChecking(false);
    if (answer === "ready") return startMeeting(group, store);
    setBlocked(answer || "error");
    if (answer && previous !== answer) void bridge.permOpenSettings(answer).catch(() => {});
  };
  useEffect(() => { setChecking(false); setBlocked(null); return () => { request.current++; }; }, [group.id]);
  useEffect(() => {
    if (!blocked || blocked === "error") return;
    const resume = () => void check(blocked);
    window.addEventListener("focus", resume, { once: true });
    return () => window.removeEventListener("focus", resume);
  });
  const cancel = () => { request.current++; setBlocked(null); setChecking(false); };
  const config = useStoreSelector((state) => state.config);
  if (group.dm || config?.team || config?.hostedWorkspace) return null;
  const nativeRoom = Boolean(globalThis.window?.ogb?.roomSpeech);
  if (ready && !nativeRoom && !speechCapabilities(capabilities, config).dictation.available) return null;
  return (
    <>
    <CallTargetButton
      meetingMembers={members}
      placement={placement}
      fill={fill}
      ink={ink}
      nativeRoom={nativeRoom}
      targetId={group.id}
      targetName={groupDisplayName(group)}
      voices={members.map((member) => member.voice)}
      setupBotId={members.find((member) => !member.voice)?.id ?? members[0]?.id}
      requireExplicitVoices
      onStart={() => track("group_call_started", { memberCount: members.length })}
      startTurns={() => { if (!checking) void check(); }}
    />
    {(checking || blocked) && (
      <AccessDialog label={t("call.group.with", { name: groupDisplayName(group) })} onCancel={cancel}>
        <p role="status">{t(blocked && !checking ? ACCESS_NEEDED[blocked] : "call.group.checkAccess")}</p>
        <div className="mt-4 flex justify-end gap-3">
          <button type="button" onClick={cancel}>{t("common.cancel")}</button>
          {blocked && <button type="button" className="rounded-lg bg-accent px-3 py-2 text-accent-ink" onClick={() => void check()}>{t("call.group.retry")}</button>}
        </div>
      </AccessDialog>
    )}
    </>
  );
}

/** The room header's call button: in Simple mode the room calls from its composer instead. */
export function RoomHeaderCallButton({ group, members }: { group: Group; members: Bot[] }) {
  const advanced = useAdvancedMode();
  return advanced ? <GroupCallButton group={group} members={members} /> : null;
}

/** Shown only in the view of the meeting's thread: a room's feed and the thread beside it must not both run the call. */
export function GroupCallOverlay({ group, members }: { group: Group; members: Bot[] }) {
  const onCall = useOnCall(), thread = useCallThread();
  if (onCall !== group.id || thread !== group.threadId) return <MeetingJevTip key={group.threadId} threadId={group.threadId} />;
  return <GroupCall key={turnsCallKey(group.id, group.threadId)} group={group} members={members} />;
}
