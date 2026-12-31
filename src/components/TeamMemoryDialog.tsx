import { JobMemory } from "@/components/workflows/JobMemory";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Brain, Check, Loader2, Pencil, Pin, Plus, Trash2, X } from "lucide-react";


import { api } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { imeComposing } from "@/lib/send-key";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import { KeyHint } from "./ShortcutHint";
import { Select } from "./Select";
import { Segmented } from "./SettingsPrimitives";

type Kind = "person" | "place" | "decision" | "term";

interface Entry {
  id: string;
  kind: Kind;
  name: string;
  detail: string;
  aliases: string[];
  status: "accepted" | "proposed";
  source: { botId: string; botName: string; threadId: string; at: number; quote?: string; messageId?: string };
  updatedAt: number;
  revision: string;
  pinned?: boolean;
  key?: string;
  history?: Array<{ name: string; detail: string; at: number }>;
}

const KINDS: Array<{ kind: Kind; titleKey: LocaleKey; hintKey: LocaleKey }> = [
  { kind: "person", titleKey: "teamMemory.kind.people", hintKey: "teamMemory.kind.peopleHint" },
  { kind: "place", titleKey: "teamMemory.kind.places", hintKey: "teamMemory.kind.placesHint" },
  { kind: "decision", titleKey: "teamMemory.kind.decisions", hintKey: "teamMemory.kind.decisionsHint" },
  { kind: "term", titleKey: "teamMemory.kind.terms", hintKey: "teamMemory.kind.termsHint" },
];

type Draft = { kind: Kind; name: string; detail: string };
type Edit = { id: string; from: Draft; value: Draft };

const sameDraft = (a: Draft, b: Draft) => a.kind === b.kind && a.name === b.name && a.detail === b.detail;

function NoteForm({ value, onChange, onSubmit, onCancel, submitLabel, disabled, saving, focusText, notice }: {
  value: Draft;
  onChange: (value: Draft) => void;
  onSubmit: () => void;
  onCancel: () => void;
  submitLabel: string;
  disabled: boolean;
  saving?: boolean;
  focusText?: boolean;
  notice?: string | null;
}) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const text = textRef.current;
    if (!focusText || !text) return;
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
  }, [focusText]);
  return (
    <div
      className="rounded-xl border border-hairline/40 bg-card p-3"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || imeComposing(event.nativeEvent)) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select size="sm"
          disabled={saving}
          value={value.kind}
          onChange={(event) => onChange({ ...value, kind: event.target.value as Kind })}
          aria-label={t("teamMemory.kindLabel")}
        >
          {KINDS.map(({ kind }) => (
            <option key={kind} value={kind}>
              {t(`teamMemory.kind.${kind}`)}
            </option>
          ))}
        </Select>
        <input
          value={value.name}
          readOnly={saving}
          maxLength={120}
          onChange={(event) => onChange({ ...value, name: event.target.value })}
          placeholder={t("teamMemory.namePlaceholder")}
          aria-label={t("teamMemory.nameLabel")}
          className="min-w-[140px] flex-1 rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[13px] text-ink outline-none focus:border-accent"
        />
      </div>
      <textarea
        ref={textRef}
        value={value.detail}
        readOnly={saving}
        rows={6}
        maxLength={600}
        onChange={(event) => onChange({ ...value, detail: event.target.value })}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || imeComposing(event.nativeEvent)) return;
          event.preventDefault();
          onSubmit();
        }}
        placeholder={t("teamMemory.detailPlaceholder")}
        aria-label={t("teamMemory.detailLabel")}
        className="mt-2 block w-full resize-y rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[13px] text-ink outline-none focus:border-accent"
      />
      {notice && <p role="alert" className="mt-2 whitespace-pre-wrap text-[12px] text-danger">{notice}</p>}
      <div className="mt-2 flex items-center gap-2">
        <button
          onClick={onSubmit}
          disabled={disabled || !value.name.trim() || !value.detail.trim()}
          className="rounded-lg bg-accent px-3 py-1 text-[13px] font-medium text-white disabled:opacity-50"
        >
          {submitLabel}
        </button>
        <KeyHint keys={isMacPlatform() ? "⌘↵" : "Ctrl+↵"} />
        <button onClick={onCancel} className="text-[13px] text-ink-secondary hover:text-ink">
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}

export function TeamMemoryDialog({ section, label, onClose }: { section: string; label: string; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [loadedIds, setLoadedIds] = useState<string[]>([]);
  const [review, setReview] = useState<boolean>();
  const [reviewError, setReviewError] = useState<string | null>(null);
  const reviewSaves = useRef(0);
  const savingReview = useRef(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const dirtyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busy = useRef(false);
  const generation = useRef(0);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>({ kind: "term", name: "", detail: "" });
  const query = `section=${encodeURIComponent(section)}`;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => {
    if (dirtyRef.current && !window.confirm(t("teamMemory.discard"))) return;
    onCloseRef.current();
  }, []);

  const load = useCallback(async (keepError = false) => {
    const requestGeneration = ++generation.current;
    const savesBefore = reviewSaves.current;
    try {
      const result: { entries: Entry[]; loadedIds: string[]; review?: boolean } = await api(`/api/team-memory?${query}`);
      if (generation.current !== requestGeneration) return;
      if (reviewSaves.current === savesBefore) setReview(result.review);
      setEntries(result.entries);
      setLoadedIds(result.loadedIds);
      if (!keepError) setError(null);
    } catch (cause) {
      if (generation.current !== requestGeneration) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [query]);

  useEffect(() => {
    setEntries(null);
    setError(null);
    void load();
    return () => { generation.current += 1; };
  }, [load]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (imeComposing(event)) return;
        event.preventDefault();
        close();
      }
      if (event.key === "Tab") {
        const controls = dialogRef.current?.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled, textarea:enabled");
        if (!controls?.length) return;
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, [close]);

  const run = async (id: string | null, request: () => Promise<{ entries: Entry[]; loadedIds?: string[] }>) => {
    if (busy.current) return false;
    busy.current = true;
    const requestGeneration = ++generation.current;
    setBusyId(id ?? "new");
    setError(null);
    try {
      const result = await request();
      if (generation.current !== requestGeneration) return false;
      setEntries(result.entries);
      setBusyId(null);
      if (result.loadedIds) setLoadedIds(result.loadedIds); else void load();
      return true;
    } catch (cause) {
      if (generation.current === requestGeneration) setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      busy.current = false;
      if (generation.current === requestGeneration) setBusyId(null);
    }
  };

  const accept = (entry: Entry) =>
    run(entry.id, () => api(`/api/team-memory/${entry.id}?${query}`, { method: "PATCH", body: JSON.stringify({ accept: true, expectedRevision: entry.revision }) }));
  const chooseReview = async (next: boolean) => {
    if (savingReview.current || next === review) return;
    savingReview.current = true;
    setReviewBusy(true);
    try {
      const saved: { review: boolean } = await api(`/api/team-memory/review?${query}`, { method: "PUT", body: JSON.stringify({ review: next }) });
      reviewSaves.current++;
      setReview(saved.review);
      setReviewError(null);
    } catch (cause) {
      setReviewError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      savingReview.current = false;
      setReviewBusy(false);
    }
  };
  const remove = (entry: Entry) => run(entry.id, () => api(`/api/team-memory/${entry.id}?${query}&revision=${entry.revision}`, { method: "DELETE" }));
  const restore = (entry: Entry, { name, detail }: { name: string; detail: string }) => {
    if (name === entry.name && detail === entry.detail) return;
    void run(entry.id, () => api(`/api/team-memory/${entry.id}?${query}`, { method: "PATCH", body: JSON.stringify({ detail, name, expectedRevision: entry.revision }) }));
  };
  const current = edit ? entries?.find((entry) => entry.id === edit.id && entry.status === "accepted") : undefined;
  const gone = Boolean(edit && entries && !current);
  const changed = Boolean(edit && current && !sameDraft(current, edit.from));
  dirtyRef.current = Boolean(edit && !sameDraft(edit.value, edit.from));

  const startEdit = ({ id, kind, name, detail }: Entry) => {
    if (dirtyRef.current && !window.confirm(t("teamMemory.discard"))) return;
    setError(null);
    setEdit({ id, from: { kind, name, detail }, value: { kind, name, detail } });
  };
  const endEdit = () => {
    setEdit(null);
    setError(null);
    dialogRef.current?.focus();
  };
  const saveEdit = async () => {
    if (busy.current || !edit || !current || !edit.value.name.trim() || !edit.value.detail.trim()) return;
    if (!dirtyRef.current) return endEdit();
    const saved = await run(current.id, () => api(`/api/team-memory/${current.id}?${query}`, { method: "PATCH", body: JSON.stringify({ ...edit.value, expectedRevision: current.revision }) }));
    if (saved) endEdit(); else await load(true);
  };
  const add = () => {
    if (!draft.name.trim() || !draft.detail.trim()) return;
    void run(null, () => api(`/api/team-memory?${query}`, { method: "POST", body: JSON.stringify(draft) })).then((saved) => {
      if (!saved) return;
      setDraft({ kind: draft.kind, name: "", detail: "" });
      setAdding(false);
    });
  };

  const proposed = (entries ?? []).filter((entry) => entry.status === "proposed");
  const editForm = edit && (
    <NoteForm
      value={edit.value}
      onChange={(value) => setEdit({ ...edit, value })}
      onSubmit={() => void saveEdit()}
      onCancel={endEdit}
      submitLabel={t("common.save")}
      disabled={busyId !== null || gone}
      saving={busyId === edit.id}
      focusText
      notice={gone ? t("teamMemory.editGone") : [
        changed && current && t("teamMemory.editChanged", {
          text: `${current.kind === edit.from.kind ? "" : `${t(`teamMemory.kind.${current.kind}`)}: `}${current.name} — ${current.detail}`,
        }),
        error,
      ].filter(Boolean).join("\n")}
    />
  );

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 sm:p-6"
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-memory-title"
        tabIndex={-1}
        className="animate-pop-in flex max-h-[min(720px,calc(100dvh-2rem))] w-full max-w-[720px] flex-col overflow-hidden rounded-2xl border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none"
      >
        <header className="flex items-start justify-between gap-4 border-b border-hairline/40 px-6 pb-4 pt-6 sm:px-8 sm:pt-7">
          <div>
            <div className="flex items-center gap-2">
              <Brain size={19} className="text-accent" />
              <h2 id="team-memory-title" className="text-[20px] font-semibold tracking-[-0.01em] text-ink">
                {t("teamMemory.title", { name: label })}
              </h2>
            </div>
            <p className="mt-1.5 max-w-[560px] text-[13px] leading-relaxed text-ink-secondary">
              {review !== undefined && t(review ? "teamMemory.descriptionAsk" : "teamMemory.descriptionShare")}
            </p>
            {review !== undefined && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px] text-ink-secondary">
                <span>{t("teamMemory.botNotes")}</span>
                <fieldset disabled={reviewBusy}>
                  <Segmented label={t("teamMemory.botNotes")} value={review ? "ask" : "share"} onChange={(next) => chooseReview(next === "ask")}
                  options={[{ value: "share", label: t("teamMemory.shareAtOnce") }, { value: "ask", label: t("teamMemory.askFirst") }]} />
                </fieldset>
                {reviewError && <span role="alert" className="text-[12px] text-danger">{reviewError}</span>}
              </div>
            )}
          </div>
          <button
            onClick={close}
            aria-label={t("teamMemory.close")}
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={19} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
          <JobMemory section={section} reload={()=>void load()}/>
          {entries === null && !error && (
            <div className="flex min-h-[200px] items-center justify-center text-ink-secondary">
              <Loader2 size={20} className="animate-spin" aria-label={t("teamMemory.loading")} />
            </div>
          )}
          {entries && <p className="mb-3 text-[12px] text-ink-secondary">{t("teamMemory.loadedSummary", { loaded: loadedIds.length, total: entries.filter(entry => entry.status === "accepted").length })}</p>}
          {error && !edit && <div role="alert" className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error} <button onClick={() => void load()} className="underline">{t("teamMemory.reload")}</button></div>}


          {proposed.length > 0 && (
            <section className="mb-5 rounded-xl border border-accent/30 bg-accent/5 p-3">
              <h3 className="text-[12px] font-medium text-accent">{t("teamMemory.waiting")}</h3>
              <ul className="mt-2 space-y-2">
                {proposed.map((entry) => (
                  <li key={entry.id} className="flex items-start gap-3 text-[13px]">
                    <span className="min-w-0 flex-1">
                      <span className="text-ink-secondary">{t(`teamMemory.kind.${entry.kind}`)}: </span>
                      <span className="font-medium text-ink">{entry.name}</span>
                      {entry.aliases.length > 0 && <span className="text-ink-secondary"> ({t("teamMemory.also")} {entry.aliases.join(", ")})</span>}
                      <span className="whitespace-pre-wrap break-words text-ink"> — {entry.detail}</span>
                      <span className="block text-[11px] text-ink-secondary">{t("teamMemory.source", { name: entry.source.botName })}{entry.source.quote && ` · ${t("teamMemory.sourceQuote", { quote: entry.source.quote })}`}</span>
                    </span>
                    <button
                      onClick={() => void accept(entry)}
                      disabled={busyId !== null}
                      className="flex shrink-0 items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-50"
                    >
                      <Check size={12} /> {t("teamMemory.remember")}
                    </button>
                    <button
                      onClick={() => void remove(entry)}
                      disabled={busyId !== null}
                      className="shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-50"
                    >
                      {t("teamMemory.skip")}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {entries !== null && entries.filter((entry) => entry.status === "accepted").length === 0 && proposed.length === 0 && (
            <div className="rounded-xl bg-inset px-4 py-6 text-center text-[13px] text-ink-secondary">
              {t("teamMemory.empty")}
            </div>
          )}

          {KINDS.map(({ kind, titleKey, hintKey }) => {
            const rows = (entries ?? []).filter((entry) => entry.status === "accepted" && entry.kind === kind);
            if (rows.length === 0) return null;
            return (
              <section key={kind} className="mb-5">
                <h3 className="text-[12px] font-medium text-ink-secondary" title={t(hintKey)}>
                  {t(titleKey)}
                </h3>
                <ul className="mt-2 divide-y divide-hairline/20 rounded-xl bg-inset">
                  {rows.map((entry) => edit?.id === entry.id ? (
                    <li key={entry.id} className="px-3 py-2 text-[13px]">{editForm}</li>
                  ) : (
                    <li key={entry.id} className="flex items-start gap-3 px-3 py-2 text-[13px]">
                      <span className="min-w-0 flex-1">
                        <span className="font-medium text-ink">{entry.name}</span>
                        {entry.aliases.length > 0 && <span className="text-ink-secondary"> ({t("teamMemory.also")} {entry.aliases.join(", ")})</span>}
                        <span className="mt-0.5 block whitespace-pre-wrap break-words px-1 py-0.5 text-ink">{entry.detail}</span>
                        <span className="block px-1 text-[11px] text-ink-secondary">
                          {entry.source.botName || t("teamMemory.you")} · {new Date(entry.updatedAt).toLocaleDateString(intlLocale())} · {loadedIds.includes(entry.id) ? t("teamMemory.loaded") : t("teamMemory.searchable")}
                        </span>
                        {!!entry.history?.length && <details className="mt-1 text-[11px] text-ink-secondary"><summary>{t("teamMemory.history")}</summary>{entry.history.map((version, index) => <div key={index} className="mt-1 whitespace-pre-wrap break-words">{new Date(version.at).toLocaleDateString(intlLocale())}: {version.name} — {version.detail} <button disabled={busyId !== null} onClick={() => restore(entry, version)} className="underline">{t("teamMemory.restore")}</button></div>)}</details>}
                      </span>
                      <button aria-label={t("teamMemory.edit", { name: entry.name })} disabled={busyId !== null} className="p-1 text-ink-secondary hover:text-accent" onClick={() => startEdit(entry)}><Pencil size={13} /></button>
                      <button aria-label={t(entry.pinned ? "teamMemory.unpin" : "teamMemory.pin", { name: entry.name })} aria-pressed={entry.pinned ?? false} disabled={busyId !== null} className="p-1 text-ink-secondary hover:text-accent" onClick={() => void run(entry.id, () => api(`/api/team-memory/${entry.id}?${query}`, { method: "PATCH", body: JSON.stringify({ pinned: !entry.pinned, expectedRevision: entry.revision }) }))}><Pin size={13} /></button>
                      <button
                        onClick={() => void remove(entry)}
                        disabled={busyId !== null}
                        aria-label={t("teamMemory.remove", { name: entry.name })}
                        className="shrink-0 rounded-md p-1 text-ink-secondary hover:text-danger disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}

          {gone && editForm}

          {adding ? (
            <NoteForm
              value={draft}
              onChange={setDraft}
              onSubmit={add}
              onCancel={() => setAdding(false)}
              submitLabel={busyId === "new" ? t("teamMemory.adding") : t("teamMemory.add")}
              disabled={busyId !== null}
            />
          ) : (
            <button
              onClick={() => setAdding(true)}
              className={cn("flex items-center gap-1.5 text-[13px] text-ink-secondary hover:text-ink", entries === null && "hidden")}
            >
              <Plus size={13} /> {t("teamMemory.addEntry")}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
