import { useState } from "react";

import { useCopyFeedback } from "@/lib/copy-text";
import { appendComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { api, type Message } from "@/state/store";
import { DRAFT_BLOCK_LIMITS, DRAFT_BLOCK_PATH } from "../../shared/draft-block";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { useStoreSelector } from "@/state/store-select";
import { SpeakButton } from "./SpeakButton";
import { returnFocusToComposer } from "./AskCard";

/** Text a bot wrote for the person to reuse, edited in place: Save keeps their version, Copy and Use in message take it
 * elsewhere. `viewOnly` (a room): shown, copied, never edited. */
export function DraftBlockCard({ botId, threadId, message, viewOnly }: { botId: string; threadId?: string; message: Message; viewOnly?: boolean }) {
  const block = message.draftBlock!;
  const tts = useStoreSelector((state) => state.config?.tts);
  const bot = useStoreSelector((state) => state.bots.find((item) => item.id === botId));
  const [text, setText] = useState(block.text);
  // A save from another client (or this one) moves the saved text: an edit not started yet follows it.
  const [saved, setSaved] = useState(block.text);
  if (saved !== block.text) {
    setSaved(block.text);
    if (text === saved) setText(block.text);
  }
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { state: copied, copy } = useCopyFeedback(text);
  const live = !viewOnly && Boolean(threadId);
  const changed = text !== block.text;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api(DRAFT_BLOCK_PATH, { method: "POST", body: JSON.stringify({ threadId, messageId: message.id, text }) });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const button = "ui-button ui-button-sm";
  return (
    <div data-draft-block={message.id}
      className="flex w-full max-w-[600px] team-look:max-w-[560px] flex-col gap-2 rounded-2xl border border-hairline/45 bg-card px-3.5 py-3 shadow-sm">
      <div className="flex items-center gap-2 text-[12px] font-medium text-ink-tertiary">
        <bdi dir="auto" className="min-w-0 truncate">{block.title || t("chat.draftBlock.title")}</bdi>
        {block.editedAt && <span className="shrink-0 font-normal">{t("chat.draftBlock.edited")}</span>}
        <div className="ms-auto flex shrink-0 items-center empty:hidden">
          <SpeakButton onPlaybackError={setPlaybackError} text={live ? text : block.text} botId={botId} messageId={message.id} voiceId={bot?.voice}
            playbackRate={bot?.voicePlaybackRate ?? tts?.playbackRate ?? 1} tts={tts} localVoice={localSystemVoiceActive()} className="opacity-100" />
        </div>
      </div>
      {live
        ? <textarea dir="auto" rows={Math.min(14, Math.max(4, text.split("\n").length + 1))} value={text} maxLength={DRAFT_BLOCK_LIMITS.text}
            aria-label={block.title || t("chat.draftBlock.title")} disabled={saving} onChange={(event) => setText(event.target.value)}
            className="w-full resize-y rounded-lg bg-inset px-2 py-1.5 text-[14px] leading-relaxed text-ink outline-none" />
        : <p dir="auto" className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink">{block.text}</p>}
      <div className="flex flex-wrap gap-2">
        {live && changed && (
          <>
            <button type="button" disabled={saving || !text.trim()} onClick={() => void save()} className={`${button} ui-button-primary`}>{t(saving ? "common.saving" : "common.save")}</button>
            <button type="button" disabled={saving} onClick={() => { setText(block.text); setError(null); }} className={button}>{t("common.cancel")}</button>
          </>
        )}
        <button type="button" onClick={copy} className={button}>
          {t(copied === "copied" ? "chat.draftBlock.copied" : copied === "failed" ? "chat.draftBlock.copyFailed" : "chat.draftBlock.copy")}
        </button>
        {live && (
          <button type="button" disabled={!text.trim()} className={button} onClick={() => {
            appendComposerDraft(`bot:${botId}:${threadId}`, text);
            returnFocusToComposer();
          }}>{t("chat.draftBlock.useInMessage")}</button>
        )}
      </div>
      {playbackError && <p role="alert" dir="auto" className="text-[13px] text-danger">{playbackError}</p>}
      {error && <p role="alert" dir="auto" className="text-[13px] text-danger">{error}</p>}
    </div>
  );
}
