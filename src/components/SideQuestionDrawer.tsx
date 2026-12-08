import { ArrowUp, GitFork, MessageCircleQuestion, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { sideQuestionFromComposer } from "@/lib/composer-commands";
import { t } from "@/lib/i18n";
import {
  askSideQuestion, currentSideQuestion, dismissSideQuestion, forkSideQuestion, openSideQuestion, sideQuestionFor, useSideQuestion,
  type SideQuestionTarget,
} from "@/state/side-question";
import { useStoreDispatch } from "@/state/store-select";
import { ChatMarkdown } from "./ChatMarkdown";
import { ELEVATED_CARD } from "./elevated";

/** `/btw <question>` in a bot's chat or a room asks beside it; a bare `/btw` opens the drawer to type there. */
export function useComposerSideQuestion({ target, text, editText, stopDictation, focusComposer }: {
  target?: SideQuestionTarget;
  text: string;
  editText: (text: string) => void;
  stopDictation: () => void;
  focusComposer: () => void;
}) {
  const question = target ? sideQuestionFromComposer(text) : null;
  const open = useSideQuestion();
  // In a room the drawer keeps the member it is talking to, even while the composer names another one.
  const shown = target && open?.threadId === target.threadId ? { botId: open.botId, threadId: open.threadId } : target;

  function submit() {
    if (!target || question === null) return;
    stopDictation();
    const open = currentSideQuestion();
    // One question at a time: a second one waits in the composer while the first is answered.
    if (question && sideQuestionFor(open, target) && open.status !== "idle") return openSideQuestion(target);
    editText("");
    if (question) void askSideQuestion(target, question);
    else openSideQuestion(target);
  }

  return { available: Boolean(target), target: shown, command: question !== null, submit, focusComposer };
}

/** `onClosed`: where focus goes once the drawer closes. In a room, `answerer` names the member that answers, and
 * `forkable` is false: a room's side answers are not kept as a fork. */
export function SideQuestionDrawer({ target, onClosed, forkable = true, answerer }: {
  target: SideQuestionTarget; onClosed: () => void; forkable?: boolean; answerer?: string;
}) {
  const state = useSideQuestion();
  const dispatch = useStoreDispatch();
  const [draft, setDraft] = useState("");
  // A follow-up typed into a closed conversation does not come back with the next one.
  const [draftSession, setDraftSession] = useState(state?.session);
  if (draftSession !== state?.session) {
    setDraftSession(state?.session);
    setDraft("");
  }
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const shown = sideQuestionFor(state, target) ? state : null;
  const focus = shown?.focus ?? 0;
  const turns = shown?.turns.length ?? 0;

  useEffect(() => {
    if (focus) fieldRef.current?.focus();
  }, [focus]);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [turns, shown?.status, shown?.error]);
  if (!shown) return null;

  const busy = shown.status !== "idle";
  const ask = () => {
    if (busy || !draft.trim()) return;
    void askSideQuestion(target, draft);
    setDraft("");
  };

  return (
    <section aria-label={t("sideQuestion.title")} data-side-question=""
      className={cn("mb-2 flex max-h-[min(50vh,440px)] flex-col overflow-hidden rounded-xl", ELEVATED_CARD)}>
      <header className="flex shrink-0 items-center gap-2 py-2 ps-3 pe-2">
        <MessageCircleQuestion size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <h2 className="truncate text-[13px] font-medium leading-[18px] text-ink">{t("sideQuestion.title")}</h2>
        <span className="min-w-0 flex-1 truncate text-[12px] leading-4 text-ink-tertiary">{t("sideQuestion.note")}</span>
        {forkable && (
          <button type="button" className="ui-button ui-button-sm shrink-0" disabled={!shown.sideId || busy}
            onClick={() => void forkSideQuestion(dispatch)}>
            <GitFork size={14} aria-hidden="true" />
            {shown.status === "forking" ? t("sideQuestion.forking") : t("sideQuestion.fork")}
          </button>
        )}
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("sideQuestion.close")} title={t("sideQuestion.close")}
          onClick={() => { dismissSideQuestion(); onClosed(); }}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div ref={logRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 pb-2">
        {turns === 0 && !busy && <p className="text-[13px] leading-[18px] text-ink-secondary">{t("sideQuestion.empty")}</p>}
        {shown.turns.map((turn, index) => turn.role === "user"
          ? <p key={index} dir="auto" className="whitespace-pre-wrap text-[13px] font-medium leading-[18px] text-ink">{turn.text}</p>
          : <div key={index} dir="auto" className="text-[13px] leading-[18px] text-ink">
            {answerer && <p className="mb-0.5 text-[12px] font-medium leading-4 text-ink-secondary">{answerer}</p>}
            <ChatMarkdown text={turn.text} />
          </div>)}
        {shown.status === "asking" && <p role="status" className="text-[13px] leading-[18px] text-ink-tertiary">{t("sideQuestion.thinking")}</p>}
        {shown.error && (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">
            <span className="min-w-0 flex-1">{shown.error.message}</span>
            {shown.error.retry !== undefined && (
              <button type="button" className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
                onClick={() => void askSideQuestion(target, shown.error!.retry!)}>
                {t("chat.retry")}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-end gap-2 border-t border-hairline px-3 py-2">
        <textarea ref={fieldRef} dir="auto" rows={1} value={draft} aria-label={turns ? t("sideQuestion.followUp") : t("sideQuestion.field")}
          placeholder={turns ? t("sideQuestion.followUp") : t("sideQuestion.field")}
          className="max-h-24 min-h-7 min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-[18px] text-ink outline-none placeholder:text-ink-tertiary"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            ask();
          }} />
        <button type="button" className="ui-icon-button shrink-0" aria-label={t("sideQuestion.send")} title={t("sideQuestion.send")}
          disabled={busy || !draft.trim()} onClick={ask}>
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
