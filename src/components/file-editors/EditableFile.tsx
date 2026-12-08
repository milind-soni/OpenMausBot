import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle, Pencil } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatTime } from "@/lib/clock-time";
import { storeDraftPart, storedDraftPart } from "@/lib/drafts";
import { answeredFileEdit, FileEditError, lineSeparatorOf, readFileVersion, saveFileEdit, takeFileEdit, type FileEditTarget } from "@/lib/file-edit";
import { t } from "@/lib/i18n";
import { Select } from "../Select";
import type { MessageAttachmentContext } from "../AttachmentPreview";
import type { Text } from "@codemirror/state";
import type { FileEditOpenResponse, FileVersion } from "../../../shared/file-edit";

const loadEditor = () => import("./TextFileEditor");
const TextFileEditor = lazy(loadEditor);

const DRAFTS_KEY = "omb-file-edit-drafts";
/** Longer drafts are kept only while the app is open: the browser's storage is shared with every other draft. */
const STORED_DRAFT_MAX_CHARS = 200_000;
const DRAFT_STORE_DELAY_MS = 400;

interface Draft { text: string; base: string }
const openDrafts = new Map<string, Draft>();

function keptDraft(key: string): Draft | undefined {
  const open = openDrafts.get(key);
  if (open) return open;
  const stored = storedDraftPart(DRAFTS_KEY, key) as Partial<Draft> | null | undefined;
  return typeof stored?.text === "string" && typeof stored.base === "string" ? { text: stored.text, base: stored.base } : undefined;
}

function keepDraft(key: string, draft: Draft | undefined): void {
  if (draft) openDrafts.set(key, draft);
  else openDrafts.delete(key);
  storeDraftPart(DRAFTS_KEY, key, draft && draft.text.length <= STORED_DRAFT_MAX_CHARS ? draft : undefined);
}

type Status = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "conflict" } | { kind: "failed"; reason: string };
type Mode = { kind: "view" } | { kind: "edit" } | { kind: "version"; version: FileVersion; text: string };

export interface EditableView {
  /** The text to draw. */
  text: string;
  /** False for an earlier version: comments belong to the file as it is now. */
  current: boolean;
}

/** A Markdown, text or HTML file beside the chat that the person can also edit by hand. Saving writes the bot's own file
 * (the one its next turn reads) and keeps what it replaced as an earlier version, which can be opened and restored.
 * `tools` are the view's own buttons; `children` draws the file. */
export function EditableFile({ enabled, fill, message, path, name, loaded, tools, children }: {
  enabled: boolean;
  /** The view fills the pane beside the chat rather than a dialog. */
  fill: boolean;
  message: MessageAttachmentContext;
  path: string;
  name: string;
  /** The text the message's copy of the file holds. */
  loaded: string;
  tools: (text: string) => ReactNode;
  children: (view: EditableView) => ReactNode;
}) {
  const target: FileEditTarget = { threadId: message.threadId, messageId: message.messageId, path };
  const draftKey = `${message.threadId}\u0000${message.messageId}\u0000${path}`;
  const [live, setLive] = useState<FileEditOpenResponse | null>(() => enabled ? answeredFileEdit(target) : null);
  const [mode, setMode] = useState<Mode>({ kind: "view" });
  const [draft, setDraft] = useState<Draft | null>(null);
  const typed = useRef<Text | null>(null);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [attempt, setAttempt] = useState(0);
  const storeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Stores the draft the timer is waiting to store; run early when the editor goes away. */
  const pendingStore = useRef<(() => void) | null>(null);
  /** The version the person picked last; an answer for any other one came too late. */
  const wantedVersion = useRef("");
  const dropStore = () => {
    if (storeTimer.current) clearTimeout(storeTimer.current);
    storeTimer.current = null;
    pendingStore.current = null;
  };

  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    takeFileEdit(target).then((opened) => {
      if (gone) return;
      setLive(opened);
      const kept = keptDraft(draftKey);
      if (kept && kept.text !== opened.text) {
        typed.current = null;
        setDraft(kept);
        setDirty(true);
        setMode({ kind: "edit" });
      }
    }, () => { if (!gone) setLive(null); });
    return () => { gone = true; };
  }, [enabled, message.threadId, message.messageId, path, attempt]);

  useEffect(() => () => {
    const store = pendingStore.current;
    dropStore();
    store?.();
  }, []);

  const edited = Boolean(live?.versions.some((version) => version.by === "you"));
  const shownText = live && edited ? live.text : loaded;
  const separator = live ? lineSeparatorOf(live.text) : undefined;
  // The editor splits on the file's own line ends; the text it gives back must join with them again.
  const textOf = (doc: Text) => doc.sliceString(0, doc.length, separator ?? "\n");

  const startEditing = () => {
    if (!live) return;
    wantedVersion.current = "";
    typed.current = null;
    setDraft({ text: live.text, base: live.sha });
    setDirty(false);
    setStatus({ kind: "idle" });
    setMode({ kind: "edit" });
  };

  const draftText = () => (typed.current ? textOf(typed.current) : draft?.text ?? "");

  const changeDraft = (doc: Text) => {
    if (!draft) return;
    typed.current = doc;
    if (!dirty) setDirty(true);
    if (status.kind === "saved" || status.kind === "failed") setStatus({ kind: "idle" });
    dropStore();
    const base = draft.base;
    const store = () => {
      dropStore();
      keepDraft(draftKey, { text: textOf(doc), base });
    };
    pendingStore.current = store;
    storeTimer.current = setTimeout(store, DRAFT_STORE_DELAY_MS);
  };

  const stopEditing = () => {
    dropStore();
    keepDraft(draftKey, undefined);
    typed.current = null;
    setDraft(null);
    setDirty(false);
    setStatus({ kind: "idle" });
    setMode({ kind: "view" });
  };

  const save = async (text: string, base: string, force = false) => {
    setStatus({ kind: "saving" });
    try {
      const saved = await saveFileEdit(target, text, base, force);
      dropStore();
      setLive((before) => before && { ...before, text, sha: saved.sha, versions: saved.versions });
      // What the person typed while the save was on its way stays a draft, from the text just saved.
      const later = typed.current ? textOf(typed.current) : text;
      if (later !== text) {
        const kept = { text: later, base: saved.sha };
        keepDraft(draftKey, kept);
        typed.current = null;
        setDraft(kept);
        // The later text is not saved yet, and "Saved" would hide that.
        setStatus({ kind: "idle" });
        return;
      }
      keepDraft(draftKey, undefined);
      typed.current = null;
      setDraft(null);
      setDirty(false);
      setMode({ kind: "view" });
      setStatus({ kind: "saved" });
    } catch (error) {
      const changed = error instanceof FileEditError && error.code === "file_changed";
      if (changed && mode.kind === "edit") setStatus({ kind: "conflict" });
      else if (changed) {
        setStatus({ kind: "failed", reason: t("fileEdit.changedReloaded") });
        setMode({ kind: "view" });
        setAttempt((n) => n + 1);
      } else setStatus({ kind: "failed", reason: error instanceof Error && error.message ? error.message : t("fileEdit.saveFailed") });
    }
  };

  const showVersion = async (id: string) => {
    wantedVersion.current = id;
    if (!id) {
      setMode({ kind: "view" });
      return;
    }
    try {
      const { text, version } = await readFileVersion(target, id);
      if (wantedVersion.current !== id) return;
      setMode({ kind: "version", version, text });
      setStatus({ kind: "idle" });
    } catch (error) {
      if (wantedVersion.current !== id) return;
      setStatus({ kind: "failed", reason: error instanceof Error && error.message ? error.message : t("fileEdit.versionFailed") });
    }
  };

  const discardAndReload = () => {
    stopEditing();
    setAttempt((n) => n + 1);
  };

  const versions = live?.versions.filter((version) => version.sha !== live.sha) ?? [];
  const versionLabel = (version: FileVersion) => t(version.by === "you" ? "fileEdit.versionYou" : "fileEdit.versionBefore", { time: formatTime(version.at) });
  const statusLine = status.kind === "saving" ? t("fileEdit.saving")
    : status.kind === "saved" ? t("fileEdit.saved")
      : mode.kind === "edit" && dirty ? t("fileEdit.unsaved") : "";

  if (mode.kind === "edit" && draft && live) {
    return <div className="flex min-h-0 flex-1 flex-col gap-2" data-file-editing
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          if (status.kind !== "saving" && dirty) void save(draftText(), draft.base);
        } else if (event.key === "Escape") {
          // Escape would close the pane around the editor; the draft stays until Cancel or Save.
          event.preventDefault();
        }
      }}>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <span role="status" className="min-w-0 flex-1 truncate text-[12px] text-ink-tertiary">{statusLine}</span>
        <button type="button" className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised" onClick={stopEditing}>{t("common.cancel")}</button>
        <button type="button" data-file-edit-save className="rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-90 disabled:opacity-60"
          disabled={status.kind === "saving" || !dirty} title={t("fileEdit.saveHint")} onClick={() => void save(draftText(), draft.base)}>{t("fileEdit.save")}</button>
      </div>
      {status.kind === "conflict" && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline/60 bg-raised/60 px-2.5 py-2 text-[13px] text-ink">
        <span className="min-w-0 flex-1">{t("fileEdit.changedElsewhere")}</span>
        <button type="button" className="rounded-lg px-2.5 py-1 text-ink-secondary hover:bg-raised" onClick={discardAndReload}>{t("fileEdit.loadNewer")}</button>
        <button type="button" className="rounded-lg px-2.5 py-1 text-accent-text hover:bg-raised" onClick={() => void save(draftText(), draft.base, true)}>{t("fileEdit.saveAnyway")}</button>
      </div>}
      {status.kind === "failed" && <p role="alert" className="text-end text-[12px] text-danger">{status.reason}</p>}
      <Suspense fallback={<div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("markdown.loading")}</div>}>
        <TextFileEditor key={draft.base} text={draft.text} lineSeparator={separator} label={t("fileEdit.editorLabel", { name })} onChange={changeDraft} />
      </Suspense>
    </div>;
  }

  const viewing = mode.kind === "version" ? mode : null;
  return <div className={cn("flex flex-col gap-2", fill && "min-h-0 flex-1")}>
    <div className="flex flex-wrap items-center justify-end gap-1">
      {versions.length > 0 && (
        <Select data-file-versions="" variant="quiet" size="sm" className="min-w-0 flex-1" aria-label={t("fileEdit.versionsAria", { name })}
          value={viewing?.version.id ?? ""} onChange={(event) => void showVersion(event.target.value)}>
          <option value="">{t("fileEdit.versionNow")}</option>
          {versions.map((version) => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
        </Select>
      )}
      {statusLine && <span role="status" className="min-w-0 truncate text-[12px] text-ink-tertiary">{statusLine}</span>}
      {viewing && live
        ? <button type="button" data-file-version-restore className="rounded-lg px-2.5 py-1 text-[13px] text-accent-text hover:bg-raised" disabled={status.kind === "saving"}
          onClick={() => void save(viewing.text, live.sha)}>{t("fileEdit.restore")}</button>
        : tools(shownText)}
      {live && !viewing && <button type="button" data-file-edit-start className="table-action" aria-label={t("fileEdit.edit", { name })} title={t("fileEdit.edit", { name })} onPointerEnter={() => void loadEditor()} onFocus={() => void loadEditor()} onClick={startEditing}><Pencil size={14} /></button>}
    </div>
    {status.kind === "failed" && <p role="alert" className="text-end text-[12px] text-danger">{status.reason}</p>}
    {children(viewing ? { text: viewing.text, current: false } : { text: shownText, current: true })}
  </div>;
}
