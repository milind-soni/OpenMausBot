import { useState } from "react";

import { endCall } from "@/lib/call";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";
import { DismissWarning } from "./DismissWarning";
import type { KeyId } from "./keys/key-catalog";
import { openKeySettings } from "./keys/key-focus";

// A call listens as it starts and again on "Try microphone", and each try puts the same note back, so a dismissed note
// stays dismissed for the rest of the session (this window). A different note still shows.
const DISMISSED_KEY = "openmausbot.call-note.dismissed";
function dismissedBefore(note: string): boolean {
  try { return sessionStorage.getItem(DISMISSED_KEY) === note; } catch { return false; }
}
function rememberDismissed(note: string): void {
  try { sessionStorage.setItem(DISMISSED_KEY, note); } catch { /* no storage: dismissed until the next try */ }
}

/** Why a call stopped listening, with one way on: try the microphone again, or, when this computer has no recognizer
 * a call can use, end the call and open the key's row in Settings. */
export function CallNote({ callId, note, fix, onRetry, className }: {
  callId: string;
  note: string;
  fix: KeyId | null;
  onRetry: () => void;
  className: string;
}) {
  const dispatch = useStoreDispatch();
  // The × hides this note's words only; its button stays, since the call has stopped listening.
  const [dismissed, setDismissed] = useState<string | null>(null);
  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-warning ${className}`}>
      {note !== dismissed && !dismissedBefore(note) && <span className="flex min-w-0 flex-1 items-start gap-1.5"><span className="min-w-0 break-words">{note}</span><DismissWarning onDismiss={() => { rememberDismissed(note); setDismissed(note); }} /></span>}
      <button
        type="button"
        data-call-note-fix={fix ?? undefined}
        onClick={fix ? () => { endCall(callId); dispatch(openKeySettings(fix)); } : onRetry}
        className="shrink-0 rounded-full border border-warning/40 px-3 py-1 text-[12px] hover:bg-warning/10"
      >
        {t(fix ? "call.turns.addListenKey" : "call.turns.tryMicrophone")}
      </button>
    </div>
  );
}
