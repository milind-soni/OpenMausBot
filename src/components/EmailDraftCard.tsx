import { ChevronDown, Mail } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useKeepDraft } from "@/hooks/use-keep-draft";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { forgetSent, keptDraft } from "@/lib/kept-drafts";
import { api, ApiError, type Message } from "@/state/store";
import { EMAIL_DRAFT_PATH, splitAddresses, type EmailDraftCardData, type EmailDraftEdit, type EmailDraftFrom } from "../../shared/email-draft";
import { holdsCredential } from "../../shared/redact";
import { Select } from "./Select";

const GMAIL_DRAFTS = "https://mail.google.com/mail/#drafts";

const LINES = "li, tr";
const PARAGRAPHS = "p, div, h1, h2, h3, h4, h5, h6, blockquote, pre, table, ul, ol";

/** The text an HTML body shows: what a reader sees, never its markup, with its line and paragraph breaks. */
export function draftBodyText(card: Pick<EmailDraftCardData, "body" | "html">): string {
  if (!card.html) return card.body;
  const page = new DOMParser().parseFromString(card.body, "text/html");
  const { body } = page;
  for (const element of body.querySelectorAll("script, style")) element.remove();
  // Line breaks in the markup itself draw as spaces; only <br> and blocks break lines.
  const words = page.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = words.nextNode(); node; node = words.nextNode()) if (!node.parentElement?.closest("pre")) node.nodeValue = (node.nodeValue ?? "").replace(/\s+/g, " ");
  for (const element of body.querySelectorAll("br")) element.replaceWith("\n");
  for (const element of body.querySelectorAll(LINES)) element.after("\n");
  // A block starts its own paragraph after text before it as well as before text after it: <div>Hi<p>Ana</p></div>.
  for (const element of body.querySelectorAll(PARAGRAPHS)) { element.before("\n\n"); element.after("\n\n"); }
  return (body.textContent ?? "").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

type PressBody = { action: "send"; draftId: string; base: EmailDraftEdit } | { action: "save"; base: EmailDraftEdit; draft: EmailDraftEdit }
  | { action: "from"; account: string; base: EmailDraftEdit; draft: EmailDraftEdit };

interface Fields { to: string; cc: string; bcc: string; subject: string; body: string }

const fieldsOf = (card: EmailDraftCardData): Fields =>
  ({ to: card.to.join(", "), cc: card.cc.join(", "), bcc: card.bcc.join(", "), subject: card.subject, body: card.body });

/** The draft as the card shows it: what an edit starts from. */
const baseOf = (card: EmailDraftCardData): EmailDraftEdit => ({ to: card.to, cc: card.cc, bcc: card.bcc, subject: card.subject, body: card.body });

export function editOf(fields: Fields): EmailDraftEdit {
  return { to: splitAddresses(fields.to), cc: splitAddresses(fields.cc), bcc: splitAddresses(fields.bcc), subject: fields.subject, body: fields.body };
}

/** The fields being edited and the draft the card showed when editing started. */
interface Edit { fields: Fields; base: EmailDraftEdit }
const same = (a: EmailDraftEdit, b: EmailDraftEdit) => JSON.stringify(a) === JSON.stringify(b);

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 gap-2 text-[13px]">
      <span className="w-14 shrink-0 text-ink-tertiary">{label}</span>
      <bdi dir="auto" className="min-w-0 break-words text-ink">{value}</bdi>
    </div>
  );
}

/** The address the draft goes from: a choice while it can still go from another one. */
function From({ from, onChange }: { from: EmailDraftFrom; onChange?: (account: string) => void }) {
  const label = t("chat.emailDraft.from");
  if (!onChange || !from.others?.length) return <Line label={label} value={from.name} />;
  return (
    <div className="flex min-w-0 items-center gap-2 text-[13px]">
      <span className="w-14 shrink-0 text-ink-tertiary">{label}</span>
      <Select size="sm" variant="quiet" className="max-w-full" aria-label={label} value={from.account} onChange={(event) => onChange(event.target.value)}>
        <option value={from.account}>{from.name}</option>
        {from.others.map((one) => <option key={one.account} value={one.account}>{one.name}</option>)}
      </Select>
    </div>
  );
}

function Field({ label, value, onChange, multiline, disabled }: { label: string; value: string; onChange: (value: string) => void; multiline?: boolean; disabled: boolean }) {
  const look = "w-full rounded-lg bg-inset px-2 py-1 text-[13px] text-ink outline-none focus:border-ink/40";
  return (
    <label className="flex flex-col gap-1 text-[12px] text-ink-tertiary">
      {label}
      {multiline
        ? <textarea dir="auto" rows={8} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} className={look} />
        : <input dir="auto" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} className={look} />}
    </label>
  );
}

export function EmailDraftCard({ threadId, message, viewOnly }: { threadId?: string; message: Message; viewOnly?: boolean }) {
  const card = message.emailDraft!;
  const keptIn = viewOnly || card.sentAt ? undefined : threadId;
  const [kept] = useState(() => {
    const edit = keptIn ? keptDraft({ threadId: keptIn, id: message.id, part: "mail" }) as Edit | undefined : undefined;
    return edit && !same(editOf(edit.fields), baseOf(card)) ? edit : null;
  });
  const current = Boolean(kept && same(kept.base, baseOf(card)));
  // Save sends the edit with its base, and the server saves nothing if Gmail changed since.
  const [editing, setEditing] = useState<Edit | null>(current ? kept : null);
  /** An edit of a draft that has changed since. The card shows the draft as it is now, and this one opens on request. */
  const [older, setOlder] = useState<Edit | null>(current ? null : kept);
  const written = editing && !same(editOf(editing.fields), editing.base) ? editing : null;
  const unsaved = written ?? older;
  useKeepDraft(keptIn, message.id, "mail", useMemo(() => (unsaved && !Object.values(unsaved.fields).some(holdsCredential) ? unsaved : undefined), [unsaved]));
  const [running, setRunning] = useState<PressBody["action"] | null>(null);
  const saving = running !== null;
  const [error, setError] = useState<string | null>(null);
  const [sentHere, setSentHere] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Send had the keyboard focus and is gone.
    if (card.sentAt && sentHere && document.activeElement === document.body) toggle.current?.focus({ preventScroll: true });
  }, [card.sentAt, sentHere]);
  const live = !viewOnly && Boolean(threadId) && !card.sentAt;
  // A card sent meanwhile (the bot sent it) drops what was being edited: it only shows what was sent.
  const [expanded, setExpanded] = useState(false);
  const [sentAt, setSentAt] = useState(card.sentAt);
  if (sentAt !== card.sentAt) {
    setSentAt(card.sentAt);
    setExpanded(false);
    setEditing(null);
    setOlder(null);
  }

  const press = async (body: PressBody): Promise<boolean> => {
    if (saving) return false;
    setRunning(body.action);
    setError(null);
    try {
      await api(EMAIL_DRAFT_PATH, { method: "POST", body: JSON.stringify({ threadId, messageId: message.id, ...body }) });
      if (keptIn && written) {
        forgetSent({ threadId: keptIn, id: message.id, part: "mail" }, written);
        setOlder(null);
      }
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      // Changed in Gmail meanwhile: the card now shows that version.
      if (failure instanceof ApiError && failure.body?.errorKey === "serverError.emailDraft.changed" && editing) {
        if (written) setOlder(written);
        setEditing(null);
      }
      return false;
    } finally {
      setRunning(null);
    }
  };

  const send = (): void => {
    setSentHere(true);
    void press({ action: "send", draftId: card.draftId, base: baseOf(card) }).then((sent) => { if (!sent) setSentHere(false); });
  };
  const save = (draft: EmailDraftEdit, base: EmailDraftEdit): Promise<boolean> => press({ action: "save", base, draft });
  /** With what the person is editing: the server saves it first. */
  const move = (account: string): void => {
    const base = editing?.base ?? baseOf(card);
    void press({ action: "from", account, base, draft: editing ? editOf(editing.fields) : base }).then((moved) => { if (moved) setEditing(null); });
  };

  const folded = card.sentAt && !expanded;
  const recipient = card.to.join(", ") || t("chat.emailDraft.noRecipient");
  const button = "ui-button ui-button-sm";
  return (
    <div data-email-draft={card.draftId} data-email-draft-sent={card.sentAt ? "" : undefined}
      className="flex w-full max-w-[600px] team-look:max-w-[560px] flex-col gap-2 rounded-2xl border border-hairline/45 bg-card px-3.5 py-3 shadow-sm">
      {card.sentAt ? (
        <button ref={toggle} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 items-center gap-2 rounded-md text-start text-[13px] text-ink">
          <Mail aria-hidden="true" size={16} className="shrink-0" />
          <span className="truncate font-medium">{t("chat.emailDraft.sent")}</span>
          <bdi dir="auto" className="min-w-0 flex-1 truncate text-ink-secondary">{recipient}</bdi>
          <ChevronDown aria-hidden="true" size={16} className={expanded ? "shrink-0 rotate-180" : "shrink-0"} />
        </button>
      ) : (
        <div className="text-[12px] font-medium text-ink-tertiary">{t("chat.emailDraft.title")}</div>
      )}
      {card.from && !folded && <From from={card.from} onChange={live && !card.html ? move : undefined} />}
      {editing && live ? (
        <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          void save(editOf(editing.fields), editing.base).then((saved) => { if (saved) setEditing(null); });
        }}>
          <Field label={t("chat.emailDraft.to")} value={editing.fields.to} onChange={(to) => setEditing({ ...editing, fields: { ...editing.fields, to } })} disabled={saving} />
          <Field label={t("chat.emailDraft.cc")} value={editing.fields.cc} onChange={(cc) => setEditing({ ...editing, fields: { ...editing.fields, cc } })} disabled={saving} />
          <Field label={t("chat.emailDraft.bcc")} value={editing.fields.bcc} onChange={(bcc) => setEditing({ ...editing, fields: { ...editing.fields, bcc } })} disabled={saving} />
          <Field label={t("chat.emailDraft.subject")} value={editing.fields.subject} onChange={(subject) => setEditing({ ...editing, fields: { ...editing.fields, subject } })} disabled={saving} />
          <Field label={t("chat.emailDraft.body")} value={editing.fields.body} onChange={(body) => setEditing({ ...editing, fields: { ...editing.fields, body } })} multiline disabled={saving} />
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={saving} className={`${button} ui-button-primary`}>{t(running === "save" ? "common.saving" : "common.save")}</button>
            <button type="button" disabled={saving} onClick={() => { setEditing(null); setError(null); }} className={button}>{t("common.cancel")}</button>
          </div>
        </form>
      ) : folded ? null : (
        <>
          <Line label={t("chat.emailDraft.to")} value={recipient} />
          {card.cc.length > 0 && <Line label={t("chat.emailDraft.cc")} value={card.cc.join(", ")} />}
          {card.bcc.length > 0 && <Line label={t("chat.emailDraft.bcc")} value={card.bcc.join(", ")} />}
          <Line label={t("chat.emailDraft.subject")} value={card.subject || t("chat.emailDraft.noSubject")} />
          <p dir="auto" className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words border-t border-hairline/45 pt-2 text-[14px] leading-relaxed text-ink">{draftBodyText(card)}</p>
          {!card.sentAt && <div className="flex flex-wrap gap-2">
            {live && !card.html && <button type="button" aria-disabled={saving || undefined} aria-busy={running === "send" || undefined} onClick={() => { if (!saving) send(); }} className={`${button} ui-button-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}>{t(running === "send" ? "chat.emailDraft.sending" : "chat.send")}</button>}
            {live && !card.html && <button type="button" disabled={saving} onClick={() => setEditing({ fields: fieldsOf(card), base: baseOf(card) })} className={button}>{t("chat.emailDraft.edit")}</button>}
            {live && !card.html && older && !same(editOf(older.fields), baseOf(card)) && <button type="button" disabled={saving} onClick={() => { setEditing({ fields: older.fields, base: baseOf(card) }); setOlder(null); setError(null); }} className={button}>{t("chat.unsavedVersion")}</button>}
            <button type="button" onClick={() => void openExternalLink(card.url ?? GMAIL_DRAFTS)} className={button}>{t("chat.emailDraft.openInGmail")}</button>
          </div>}
        </>
      )}
      {!folded && [
        ...(card.from?.left ?? []).map((account) => t("chat.emailDraft.oldStays", { account })),
        ...(card.from?.copy ?? []).map((account) => t("chat.emailDraft.mayHaveCopy", { account })),
      ].map((line) => <p key={line} dir="auto" className="text-[13px] text-ink-secondary">{line}</p>)}
      <span role="status" className="sr-only">{running === "send" ? t("chat.emailDraft.sending") : sentHere && card.sentAt ? t("chat.emailDraft.sent") : ""}</span>
      {!card.sentAt && error && <p role="alert" dir="auto" className="text-[13px] text-danger">{error}</p>}
    </div>
  );
}
