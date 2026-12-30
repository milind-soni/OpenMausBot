import { useRef, useState } from "react";
import { t } from "@/lib/i18n";
import type { FeedbackOffer } from "@/lib/chat-feedback";
import { fetchMemoryDoc, fetchMemoryOverview, MEMORY_INDEX, saveMemoryDoc } from "@/lib/memory";

const button = "min-h-9 rounded-lg px-3 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
type Props = { offer: FeedbackOffer; name: string; onClose: () => void };

export function ChatFeedback({ offer, name, onClose }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(offer.draft);
  const [status, setStatus] = useState("");
  const [saved, setSaved] = useState<{ prior: string; hash: string }>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const preference = draft.trim().replace(/\s+/g, " ");
  const { botId, team } = offer;

  async function save() {
    if (lock.current || !preference) return;
    lock.current = true;
    setBusy(true);
    setStatus("");
    try {
      if (saved) {
        const undo = await saveMemoryDoc(botId, MEMORY_INDEX, saved.prior, saved.hash, team);
        if (undo.ok) onClose();
        else setStatus(t("chatFeedback.undoConflict"));
        return;
      }
      const [doc, { index }] = await Promise.all([fetchMemoryDoc(botId, MEMORY_INDEX, team), fetchMemoryOverview(botId, team)]);
      const note = t("chatFeedback.note", { preference });
      if (doc.text.split("\n").includes(note)) return setStatus(t("chatFeedback.exists"));
      const text = doc.text + (doc.text && !doc.text.endsWith("\n") ? "\n" : "") + note + "\n";
      if (text.split("\n").length - 1 > index.maxLines || new TextEncoder().encode(text).length > index.maxBytes) {
        return setStatus(t("chatFeedback.full"));
      }
      const result = await saveMemoryDoc(botId, MEMORY_INDEX, text, doc.hash, team);
      if (!result.ok) return setStatus(t("chatFeedback.conflict"));
      setSaved({ prior: doc.text, hash: result.doc.hash });
    } catch {
      setStatus(t(saved ? "chatFeedback.undoFailed" : "chatFeedback.failed"));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <section aria-label={t("chatFeedback.label")} className="mb-2 rounded-xl border border-hairline bg-inset p-2 text-[13px] text-ink"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !busy) { event.stopPropagation(); onClose(); }
    }}>
    <div className="flex flex-wrap items-center gap-x-1">
      <p aria-live="polite" className="min-w-36 flex-1 px-2">{t(saved ? "chatFeedback.saved" : "chatFeedback.ask", { name })}</p>
      {!editing && <button type="button" className={button} onClick={() => setEditing(true)}>{t("chatFeedback.review")}</button>}
      {saved && <button type="button" className={button} disabled={busy} onClick={save}>{t("common.undo")}</button>}
      <button type="button" className={button} disabled={busy} onClick={onClose}>{t(saved ? "common.close" : "chatFeedback.once")}</button>
    </div>
    {editing && !saved && <div className="space-y-1 px-2">
      <label className="block">{t("chatFeedback.change")}
        <textarea className="mt-1 block w-full resize-none rounded-lg border border-hairline bg-raised p-2"
          rows={2} dir="auto" maxLength={500} value={draft} disabled={busy} placeholder={t("chatFeedback.example")}
          onChange={event => setDraft(event.target.value)} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-36 flex-1 text-ink-secondary">{t(team ? "chatFeedback.mine" : "chatFeedback.scope", { name })}</p>
        <button type="button" className={button} disabled={!preference || busy} onClick={save}>{t("chatFeedback.save")}</button>
      </div>
    </div>}
    {status && <p role="status" className="px-2 text-ink-secondary">{status}</p>}
  </section>;
}
