import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { callKey, callThread, currentCall, deferCallCleanup, endCall } from "@/lib/call";
import { t } from "@/lib/i18n";
import { desktopShowsOtherServer } from "@/lib/other-server";
import { speaker } from "@/lib/tts";
import { useStoreDispatch } from "@/state/store-select";
import type { Group, Message } from "@/state/store";

function remoteMacCall() {
  const desktop = globalThis.window?.ogb;
  return desktop?.platform === "darwin" && (desktopShowsOtherServer() || desktop.remoteClient?.active === true);
}

export function turnsCallKey(id: string, threadId?: string) {
  return remoteMacCall() ? id : threadId ?? "turns";
}

function CallStart({ id, name, children }: { id: string; name: string; children: ReactNode }) {
  // Loading the call view can outlast the activation from the header button.
  const [needsClick, setNeedsClick] = useState(() =>
    Boolean(globalThis.window?.ogb?.roomSpeech) && navigator.userActivation?.isActive === false,
  );
  if (!needsClick) return children;
  return (
    <div className="flex items-center justify-between gap-2 p-2">
      <button type="button" onClick={() => setNeedsClick(false)}>
        {t("call.turns.callName", { name })}
      </button>
      <button type="button" onClick={() => endCall(id)}>{t("call.live.hangUp")}</button>
    </div>
  );
}

interface Props {
  name: string;
  id: string;
  threadId?: string;
  room?: Group;
  messages: readonly Message[];
  children: ReactNode;
}

export function TurnsCallGuard({ name, id, threadId, room, messages, children }: Props) {
  const dispatch = useStoreDispatch();
  const remoteMac = remoteMacCall();
  const destination = remoteMac ? JSON.stringify([
    id, threadId, room?.name, room?.memberIds,
    room?.farMembers?.map(({ id, name, place, state }) => [id, name, place, state]),
  ]) : null;
  const [original] = useState(destination);
  const changed = destination !== original;
  const pending = remoteMac && messages.some(({ kind, card }) =>
    kind === "options" && card?.requestId && !card.answered && !card.dismissed && (!card.tool || !card.expired),
  );
  // A resolved card is not consent to start another capture at the current destination.
  const [paused, setPaused] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const ownedThread = callThread();
    return () => {
      mounted.current = false;
      deferCallCleanup(id, () => mounted.current || callThread() !== ownedThread);
    };
  }, [id]);

  useLayoutEffect(() => {
    if (changed) {
      if (currentCall() !== id) return;
      endCall(id);
      dispatch({ type: "error", message: t("call.turns.conversationChanged") });
      return;
    }
    if (!pending && !paused) return;
    setPaused(true);
    if (currentCall() === id) speaker.stop();
    const onKey = (event: KeyboardEvent) => {
      if (callKey(event) !== "hang-up") return;
      event.preventDefault();
      endCall(id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changed, dispatch, id, paused, pending]);

  if (changed) return null;

  if (!pending && !paused) return <CallStart id={id} name={name}>{children}</CallStart>;
  return (
    <div role="status" className="pointer-events-auto mx-5 mb-2 flex items-center gap-3 rounded-xl bg-panel px-3 py-2 text-sm text-ink">
      <span>{t(pending ? "call.turns.answerOnScreen" : "call.turns.restartAfterAnswer")}</span>
      <button type="button" className="ml-auto shrink-0 font-medium" aria-label={t("call.live.hangUp")} onClick={() => endCall(id)}>
        {t("call.live.hangUp")}
      </button>
    </div>
  );
}
