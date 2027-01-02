import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { keepMessageEdit, keptMessageEdit } from "@/lib/kept-drafts";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import { useTeamShell } from "@/lib/team-shell";
import type { userBubbleStyle } from "@/lib/user-bubble-tone";
import { holdsCredential } from "../../shared/redact";
import { returnFocusToComposer } from "./AskCard";
import { SIMPLE_BUBBLE_MAX, SIMPLE_USER_BUBBLE } from "./chat-bubble";

/** Edits one of your sent messages in place, in the bubble's own shape; the send key resubmits and Escape cancels. An
 * edit left for another chat is there again, without taking the focus. */
export function BubbleEditor({
  threadId,
  messageId,
  initial,
  onCancel,
  onSubmit,
  bubbleStyle,
}: {
  threadId: string;
  messageId: string;
  initial: string;
  onCancel: () => void;
  onSubmit: (text: string) => void;
  bubbleStyle?: ReturnType<typeof userBubbleStyle>;
}) {
  const simple = !useAdvancedMode(), shell = useTeamShell();
  const [kept] = useState(() => { const edit = keptMessageEdit(threadId); return edit?.messageId === messageId ? edit.text : undefined; });
  const [draft, setDraft] = useState(kept ?? initial);
  useEffect(() => keepMessageEdit(threadId, draft !== initial && !holdsCredential(draft) ? { messageId, text: draft } : undefined), [threadId, messageId, draft, initial]);
  const sendKey = useSendKey();
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || kept !== undefined) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const submit = () => {
    if (!draft.trim()) return;
    onSubmit(draft.trim());
    if (shell) returnFocusToComposer();
  };
  const cancel = () => {
    onCancel();
    if (shell) returnFocusToComposer();
  };
  return (
    <div
      data-chat-bubble={simple ? "simple" : ""}
      className={cn(
        "w-full",
        simple ? cn(SIMPLE_BUBBLE_MAX, SIMPLE_USER_BUBBLE, "py-2") : "max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl border border-hairline/40 bg-bubble-user px-4 py-3",
        bubbleStyle && "user-bubble-colored",
      )}
      style={bubbleStyle}
    >
      <textarea
        ref={ref}
        dir="auto"
        aria-label={t("chat.editMessage")}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (sendsMessage(e.nativeEvent, sendKey)) {
            e.preventDefault();
            submit();
          }
          if (e.key === "Escape") cancel();
        }}
        rows={Math.min(10, Math.max(2, draft.split("\n").length))}
        className={cn("w-full resize-none bg-transparent text-ink focus:outline-none in-data-team-layout:touch:text-[16px]", simple ? "leading-[22px]" : "text-[15px] leading-relaxed")}
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          onClick={cancel}
          className="rounded-full px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink in-data-team-layout:touch:min-h-10 in-data-team-layout:touch:px-4"
        >
          {t("common.cancel")}
        </button>
        <button
          onClick={submit}
          disabled={!draft.trim()}
          className="rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white disabled:opacity-40 in-data-team-layout:touch:min-h-10 in-data-team-layout:touch:px-4"
        >
          {t("chat.send")}
        </button>
      </div>
    </div>
  );
}
