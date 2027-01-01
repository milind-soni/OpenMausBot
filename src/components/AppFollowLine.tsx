// The quiet line of a chat whose bot follows an email it sent, with Don't while it does. The row's own words are for clients
// that don't know the field.
import { Reply } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { api, type Message } from "@/state/store";

export function AppFollowLine({ threadId, follow }: { threadId: string; follow: NonNullable<Message["appFollow"]> }) {
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const words = useRef<HTMLSpanElement>(null), pressed = useRef(false);
  useEffect(() => {
    // The button that had the keyboard focus is gone.
    if (follow.closed && pressed.current && document.activeElement === document.body) words.current?.focus({ preventScroll: true });
  }, [follow.closed]);
  async function stop() {
    if (asking) return;
    pressed.current = true;
    setAsking(true);
    setFailed(false);
    try {
      await api(`/api/threads/${encodeURIComponent(threadId)}/app-follows/${encodeURIComponent(follow.id)}/stop`, { method: "POST" });
    } catch {
      setFailed(true);
    } finally {
      setAsking(false);
    }
  }
  return (
    <div data-app-follow className="flex min-w-0 items-center gap-1.5 py-0.5 pl-0.5 text-[12px] text-ink-tertiary">
      <Reply size={12} aria-hidden="true" className="shrink-0" />
      <span ref={words} tabIndex={-1} role="status" className="min-w-0 truncate rounded-sm">{t(follow.closed ? "watch.card.notFollowing" : "watch.card.following")}</span>
      {!follow.closed && (
        <>
          <span aria-hidden="true">·</span>
          <button type="button" onClick={() => { void stop(); }} aria-disabled={asking || undefined}
            className="shrink-0 text-ink-secondary underline-offset-2 hover:underline aria-disabled:opacity-60">
            {t("chat.appFollow.dont")}
          </button>
          <span role="status" className="text-danger">{failed && t("chat.appFollow.failed")}</span>
        </>
      )}
    </div>
  );
}
