import { AlertTriangle, Code, Copy, Eye, FilePlus2, FolderOpen, Pencil, Save, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { t } from "@/lib/i18n";
import type { WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { MarkdownEditor, MarkdownView } from "../MarkdownEditor";
import { Switch } from "../SettingsPrimitives";
import { readSkillFileApi } from "./finder-api";
import { SkillFileTree } from "./SkillFileTree";

const WIDTH_PREF_KEY = "omb-skills-finder-inspector-w";
const DEFAULT_WIDTH = 380;
const MIN_WIDTH = 280;
const MAX_WIDTH = 640;

function readSavedWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_PREF_KEY));
    if (Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= MAX_WIDTH) return raw;
  } catch {}
  return DEFAULT_WIDTH;
}

export function FinderInspector({
  skill,
  locationLabel,
  selectedFile,
  botContextId,
  pluginSkills,
  busy,
  startEditing,
  onClearStartEditing,
  onSelectFile,
  onToggleEnabled,
  onSaveFile,
  onSaveError,
  onCreateFile,
  onDeleteFile,
  onDuplicate,
  onCopyToWorkspace,
  onRemove,
  onTogglePlugin,
  onRemovePlugin,
  onReveal,
  onClose,
}: {
  skill: WorkspaceSkillItem;
  locationLabel: string;
  selectedFile: string;
  botContextId?: string;
  pluginSkills: readonly WorkspaceSkillItem[];
  busy: boolean;
  startEditing?: boolean;
  onClearStartEditing?: () => void;
  onSelectFile: (file: string) => void;
  onToggleEnabled: (skill: WorkspaceSkillItem) => void;
  onSaveFile: (skill: WorkspaceSkillItem, path: string, content: string) => Promise<void>;
  onSaveError?: (message: string) => void;
  onCreateFile: (skill: WorkspaceSkillItem, path: string) => Promise<void>;
  onDeleteFile: (skill: WorkspaceSkillItem, path: string) => Promise<void>;
  onDuplicate: (skill: WorkspaceSkillItem) => void;
  onCopyToWorkspace: (skill: WorkspaceSkillItem) => void;
  onRemove: (skill: WorkspaceSkillItem) => void;
  onTogglePlugin: (name: string, enabled: boolean) => void;
  onRemovePlugin: (name: string) => void;
  onReveal?: (path: string) => void;
  onClose: () => void;
}) {
  const [width, setWidth] = useState<number>(readSavedWidth);
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingFiles, setSavingFiles] = useState<ReadonlySet<string>>(new Set());
  const [addingFile, setAddingFile] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [error, setError] = useState("");
  const [rawView, setRawView] = useState<boolean | null>(null);
  const shownFile = useRef("");
  const inFlight = useRef(new Set<string>());
  shownFile.current = `${skill.id}:${selectedFile}`;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    setEditing(false);
    setRawView(null);
    setContent("");
    setDraft("");
    void readSkillFileApi(skill.id, selectedFile)
      .then((text) => {
        if (!alive) return;
        setContent(text);
        setDraft(text);
        if (startEditing && skill.editable) {
          setEditing(true);
          onClearStartEditing?.();
        }
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : t("skills.error.load"));
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [skill.id, selectedFile]);

  const isMarkdown = /\.(?:md|markdown)$/i.test(selectedFile);
  const savingHere = savingFiles.has(`${skill.id}:${selectedFile}`);
  const sourceShown = rawView ?? !skill.editable;
  const enabledHere = botContextId ? skill.enabled && !skill.botOff.includes(botContextId) : skill.enabled;

  const plugin = skill.plugin;
  const pluginSkillsOn = pluginSkills.filter((item) => item.enabled);
  const pluginOnHere = botContextId !== undefined && pluginSkillsOn.some((item) => !item.botOff.includes(botContextId));

  const save = async () => {
    const saved = shownFile.current;
    if (inFlight.current.has(saved)) return;
    inFlight.current.add(saved);
    setSavingFiles((now) => new Set(now).add(saved));
    setError("");
    try {
      await onSaveFile(skill, selectedFile, draft);
      if (shownFile.current === saved) {
        setContent(draft);
        setEditing(false);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : t("skills.error.update");
      if (shownFile.current === saved) setError(message);
      else onSaveError?.(`${selectedFile}: ${message}`);
    } finally {
      inFlight.current.delete(saved);
      setSavingFiles((now) => {
        const left = new Set(now);
        left.delete(saved);
        return left;
      });
    }
  };

  const submitNewFile = async () => {
    const trimmed = newFileName.trim().replace(/^\/+/, "");
    if (!trimmed) return;
    setSaving(true);
    setError("");
    try {
      await onCreateFile(skill, trimmed);
      setNewFileName("");
      setAddingFile(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setSaving(false);
    }
  };

  const startResize = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const dir = document.documentElement.dir === "rtl" ? -1 : 1;
    let latest = startW;
    const onMove = (ev: globalThis.PointerEvent) => {
      latest = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(startW + (startX - ev.clientX) * dir)));
      setWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      try { localStorage.setItem(WIDTH_PREF_KEY, String(latest)); } catch {}
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <aside
      aria-label={t("skillsFinder.inspectorAria")}
      data-finder-inspector={skill.id}
      style={{ width }}
      className="relative flex shrink-0 flex-col overflow-hidden border-s border-edge bg-panel max-md:fixed max-md:inset-y-0 max-md:end-0 max-md:z-40 max-md:!w-[min(380px,92vw)] max-md:shadow-xl"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("skillsFinder.inspectorAria")}
        onPointerDown={startResize}
        className="absolute inset-y-0 start-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/35 max-md:hidden"
      />
      <div className="flex items-start gap-2 border-b border-hairline/40 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink" title={skill.name}>{skill.name}</div>
          <div className="mt-0.5 truncate text-[12px] text-ink-secondary">
            {locationLabel && locationLabel !== skill.source ? `${locationLabel} · ${skill.source}` : skill.source}
          </div>
        </div>
        {skill.origin !== "computer" && (
          <Switch
            checked={enabledHere}
            aria-label={t(enabledHere ? "skills.library.disable" : "skills.library.enable", { skill: skill.name })}
            onClick={() => onToggleEnabled(skill)}
          />
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
        {skill.warnings.length > 0 && (
          <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{skill.warnings.join(" · ")}</span>
          </div>
        )}

        {skill.origin === "computer" && (
          <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3">
            <p className="text-[12px] text-ink-secondary">{t("skillsFinder.computerReadOnlyHint")}</p>
            <button type="button" onClick={() => onCopyToWorkspace(skill)} className="ui-button ui-button-sm ui-button-primary self-start">
              <Copy size={13} aria-hidden="true" />
              {t("skillsFinder.addToWorkspace")}
            </button>
          </div>
        )}

        {plugin && (
          <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 text-[12px] text-ink-secondary">
                <div dir="auto" className="break-words">
                  {t("skillsFinder.plugin.partOf", { name: plugin.version ? `${plugin.name} ${plugin.version}` : plugin.name })}
                </div>
                <div className="text-ink-tertiary">{t("skillsFinder.plugin.skillCount", { count: pluginSkills.length })}</div>
                {botContextId && !pluginSkillsOn.length && <div className="text-ink-tertiary">{t("skillsFinder.plugin.allOff")}</div>}
              </div>
              {botContextId && (
                <Switch
                  checked={pluginOnHere}
                  disabled={busy || !pluginSkillsOn.length}
                  aria-label={t("skillsFinder.plugin.useWithBot")}
                  onClick={() => onTogglePlugin(plugin.name, !pluginOnHere)}
                />
              )}
            </div>
            <button type="button" disabled={busy} onClick={() => onRemovePlugin(plugin.name)} className="ui-button ui-button-sm self-start text-danger hover:bg-danger/10">
              <Trash2 size={13} aria-hidden="true" />
              {t("skillsFinder.plugin.remove")}
            </button>
          </div>
        )}

        <section className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-ink-tertiary">{t("skillsFinder.files")}</span>
            {skill.editable && (
              <button
                type="button"
                onClick={() => setAddingFile((v) => !v)}
                className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
              >
                <FilePlus2 size={13} aria-hidden="true" />
                {t("skillsFinder.newFile")}
              </button>
            )}
          </div>
          {addingFile && (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => { e.preventDefault(); void submitNewFile(); }}
            >
              <input
                dir="auto"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                placeholder={t("skillsFinder.newFilePlaceholder")}
                aria-label={t("skillsFinder.newFile")}
                className="h-7 min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-2 font-mono text-[12px] text-ink outline-none focus:border-focus"
              />
              <button type="submit" disabled={saving || savingFiles.size > 0 || !newFileName.trim()} className="ui-button ui-button-sm">
                {t("common.add")}
              </button>
            </form>
          )}
          <SkillFileTree
            files={skill.files}
            selectedFile={selectedFile}
            editable={skill.editable}
            onSelectFile={onSelectFile}
            onDeleteFile={(file) => void onDeleteFile(skill, file)}
          />
        </section>

        <section className="flex min-h-0 flex-1 flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="truncate text-[12px] font-medium text-ink-secondary">{selectedFile}</span>
            {isMarkdown && !editing && !loading && (
              <button
                type="button"
                aria-label={t(sourceShown ? "chat.showRenderedMarkdown" : "chat.showRawMarkdown")}
                title={t(sourceShown ? "chat.showRenderedMarkdown" : "chat.showRawMarkdown")}
                onClick={() => setRawView(!sourceShown)}
                className="ms-auto me-1 flex items-center rounded-md p-1 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
              >
                {sourceShown ? <Eye size={14} aria-hidden="true" /> : <Code size={14} aria-hidden="true" />}
              </button>
            )}
            {skill.editable && !editing && (
              <button
                type="button"
                data-finder-edit
                onClick={() => setEditing(true)}
                className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
              >
                <Pencil size={12} aria-hidden="true" />
                {t("botSettings.simple.edit")}
              </button>
            )}
            {editing && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={savingHere}
                  onClick={() => { setDraft(content); setEditing(false); }}
                  className="rounded-md px-1.5 py-0.5 text-[12px] text-ink-secondary hover:bg-ink/[0.06]"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  data-finder-save
                  disabled={savingHere}
                  onClick={() => void save()}
                  className="ui-button ui-button-sm ui-button-primary"
                >
                  <Save size={12} aria-hidden="true" />
                  {savingHere ? t("skills.write.saving") : t("botAccess.folder.save")}
                </button>
              </div>
            )}
          </div>
          {loading ? (
            <div className="rounded-xl bg-inset p-3 text-[12px] text-ink-tertiary">{t("skills.loading")}</div>
          ) : editing && isMarkdown ? (
            <MarkdownEditor value={draft} onChange={setDraft} onSave={() => void save()} ariaLabel={selectedFile} disabled={savingHere} />
          ) : isMarkdown && !sourceShown ? (
            <MarkdownView text={content} className="min-h-[160px] flex-1 overflow-auto" />
          ) : editing ? (
            <textarea
              dir="auto"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  void save();
                }
              }}
              aria-label={selectedFile}
              readOnly={savingHere}
              className="min-h-[220px] flex-1 resize-none rounded-xl border border-hairline bg-inset p-3.5 font-mono text-[13px] leading-[1.6] text-ink outline-none focus:border-focus"
            />
          ) : (
            <pre className="min-h-[160px] flex-1 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-inset p-3.5 font-mono text-[13px] leading-[1.6] text-ink">
              {content}
            </pre>
          )}
          {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
        </section>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-hairline/40 px-4 py-2.5">
        {skill.diskPath && onReveal && (
          <button type="button" onClick={() => onReveal(skill.diskPath!)} className="ui-button ui-button-sm">
            <FolderOpen size={13} aria-hidden="true" />
            {t("skillsFinder.reveal")}
          </button>
        )}
        <button type="button" onClick={() => onDuplicate(skill)} className="ui-button ui-button-sm">
          <Copy size={13} aria-hidden="true" />
          {t("skillsFinder.duplicate")}
        </button>
        {!skill.readOnly && (
          <button
            type="button"
            onClick={() => onRemove(skill)}
            className="ui-button ui-button-sm ms-auto text-danger hover:bg-danger/10"
          >
            <Trash2 size={13} aria-hidden="true" />
            {t("skills.remove")}
          </button>
        )}
      </div>
    </aside>
  );
}
