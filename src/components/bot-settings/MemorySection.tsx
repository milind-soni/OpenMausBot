import { FileText, FolderOpen, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import {
  MEMORY_INDEX,
  SOUL_PATH,
  capacityStatus,
  deleteMemoryDoc,
  fetchMemoryDoc,
  fetchMemoryJournal,
  fetchMemoryOverview,
  formatBytes,
  journalSource,
  journalSourceKey,
  fileLabel,
  openMemoryLocation,
  revertMemoryChange,
  saveMemoryDoc,
  tidyMemoryNow,
  tidySummary,
  noticedCount,
  topicFileName,
  type UpkeepStatus,
  type MemoryCapacity,
  type MemoryFileInfo,
  type MemoryJournalRow,
  type MemoryOverview,
  type LendingReview,
  markMemoryReviewed,
} from "@/lib/memory";
import { localizedRelativeTime } from "@/lib/relative-time";
import { imeComposing } from "@/lib/send-key";
import { shortPath } from "@/lib/short-path";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { roomMemoryCaptureEnabled } from "@/lib/feature-flags";
import { isPlaceId } from "@/lib/place-chat";
import { api, ApiError, type Bot, type ConfigStatus } from "@/state/store";
import { Switch } from "../SettingsPrimitives";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { inputCls } from "./field";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useMinuteTick } from "@/lib/minute-tick";
import { ThreadMemoryCard } from "../bot-panel/MemoryText";
import { MemoryModelSetting } from "./MemoryModelSetting";
import { useMemoryUpkeepStatus } from "./use-memory-upkeep-status";

const buttonCls = "rounded-lg bg-control px-3 py-1.5 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50";
const quietButtonCls = "rounded-md px-2 py-1 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";

interface Editing {
  path: string;
  text: string;
  hash: string;
  base: string;
  unanswered?: string[];
  dirty: boolean;
}

interface Conflict {
  path: string;
  current: string;
  currentHash: string;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const fromDoc = ({ path, text, hash }: { path: string; text: string; hash: string }): Editing =>
  ({ path, text, hash, base: text, dirty: false });

const isLog = (path: string) => path.startsWith("memory/log/");

const addsLinesTo = (current: string, earlier: string) => current.startsWith(earlier)
  && (earlier === "" || earlier.endsWith("\n") || current.length === earlier.length || current[earlier.length] === "\n");

function keepAppended(edited: string, { base, unanswered }: Pick<Editing, "base" | "unanswered">, current: string): string | null {
  const known = [base, ...(unanswered ?? [])]
    .filter((text) => addsLinesTo(current, text))
    .sort((a, b) => b.length - a.length)[0];
  if (known === undefined) return null;
  const suffix = current.slice(known.length);
  const added = known && !known.endsWith("\n") ? suffix.replace(/^\n/, "") : suffix;
  if (!added) return edited;
  return edited && !edited.endsWith("\n") ? `${edited}\n${added}` : edited + added;
}

function localizedTidySummary(report: Parameters<typeof tidySummary>[0]): string {
  const parts: string[] = [];
  const add = (count: number | undefined, one: "memory.upkeep.summary.archived.one" | "memory.upkeep.summary.merged.one" | "memory.upkeep.summary.crossed.one" | "memory.upkeep.summary.filed.one" | "memory.upkeep.summary.moved.one", many: "memory.upkeep.summary.archived.many" | "memory.upkeep.summary.merged.many" | "memory.upkeep.summary.crossed.many" | "memory.upkeep.summary.filed.many" | "memory.upkeep.summary.moved.many") => {
    if (count) parts.push(t(count === 1 ? one : many, { count }));
  };
  add(report.expired, "memory.upkeep.summary.archived.one", "memory.upkeep.summary.archived.many");
  add(report.duplicates, "memory.upkeep.summary.merged.one", "memory.upkeep.summary.merged.many");
  add(report.superseded, "memory.upkeep.summary.crossed.one", "memory.upkeep.summary.crossed.many");
  add(report.organized, "memory.upkeep.summary.filed.one", "memory.upkeep.summary.filed.many");
  add(report.archived, "memory.upkeep.summary.moved.one", "memory.upkeep.summary.moved.many");
  const summary = parts.length ? parts.join(", ") : t("memory.upkeep.summary.none");
  return summary.charAt(0).toUpperCase() + summary.slice(1);
}

function localizedJournalSummary(row: MemoryJournalRow, botName: string): string {
  const who = row.via === "team-setup" ? t("memory.journal.actor.teamSetup") : row.actor === "bot" ? botName
    : row.actor === "import" ? t("memory.journal.actor.import") : row.actor === "upkeep" ? t("memory.journal.actor.upkeep") : t("memory.journal.actor.you");
  const file = fileLabel(row.path);
  const topic = row.path === MEMORY_INDEX ? file : row.path === SOUL_PATH ? t("memory.journal.instructions")
    : row.path.startsWith("memory/log/") ? t("memory.journal.log", { file }) : t("memory.journal.topic", { file });
  const lines = (count: number) => t(count === 1 ? "memory.journal.line.one" : "memory.journal.line.many", { count });
  if (row.kind === "created") return t("memory.journal.created", { who, topic, detail: row.added ? t("memory.journal.withLines", { lines: lines(row.added) }) : "" });
  if (row.kind === "deleted") return t("memory.journal.deleted", { who, topic });
  if (row.added && !row.removed) return t("memory.journal.added", { who, lines: lines(row.added), topic });
  if (row.removed && !row.added) return t("memory.journal.removed", { who, lines: lines(row.removed), topic });
  return t("memory.journal.rewrote", { who, lines: lines(Math.max(row.added, row.removed)), topic });
}

export function LendingReviewNotice({ changed, stale, busy, onReviewed }: { changed: readonly string[]; stale: boolean; busy: boolean; onReviewed: () => void }) {
  return (
    <div role="status" className="rounded-xl border border-danger/40 bg-card p-4">
      <p className="text-[13px] leading-relaxed text-ink">{t(stale ? "memory.lendingReviewStale" : "memory.lendingReview")}</p>
      {changed.length > 0 && (
        <>
          <p className="mt-2 text-[12px] text-ink-secondary">{t("memory.lendingReviewChanged")}</p>
          <ul className="mt-1 space-y-0.5">
            {changed.map((file) => (
              <li key={file} className="break-all font-mono text-[12px] text-ink">{file}</li>
            ))}
          </ul>
        </>
      )}
      <button type="button" className={cn(buttonCls, "mt-3")} disabled={busy} onClick={onReviewed}>
        {t("memory.lendingReviewed")}
      </button>
    </div>
  );
}

export function MemorySection({ bot, active = true, onToggle }: { bot: Bot; active?: boolean; onToggle: (enabled: boolean) => void }) {
  const { capabilities } = useDesktopCapabilities();
  // A fine-grained choice: Advanced only. Every bot learns into About me unless this bot's switch says otherwise.
  const advanced = useAdvancedMode();
  const [overview, setOverview] = useState<MemoryOverview | null>(null);
  const [journal, setJournal] = useState<MemoryJournalRow[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [savedDraft, setSavedDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reverting, setReverting] = useState<string | null>(null);
  const [undoRefused, setUndoRefused] = useState<{ id: string; message: string } | null>(null);
  const [newTopic, setNewTopic] = useState("");
  const upkeep = useMemoryUpkeepStatus(bot, active && bot.memoryEnabled !== false && bot.memoryUpkeep !== false);
  const [tidying, setTidying] = useState(false);
  const [lendingReview, setLendingReview] = useState<LendingReview | null>(null);
  const [lendingReviewStale, setLendingReviewStale] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const learnFromRooms = roomMemoryCaptureEnabled(state.config);
  // Learning from rooms is a setting of the whole app, this computer's here: a bot of another place leaves it to its own.
  const placed = isPlaceId(bot.id);
  const [roomsSaving, setRoomsSaving] = useState(false);
  const [roomsError, setRoomsError] = useState("");

  const reads = useRef(0);
  const opening = useRef(0);
  const dropPendingReads = () => {
    reads.current += 1;
  };
  const startRead = () => {
    dropPendingReads();
    const mine = reads.current;
    return () => mine === reads.current;
  };

  const refresh = async (openPath?: string) => {
    const latest = openPath && !opening.current ? startRead() : () => false;
    const [nextOverview, nextJournal] = await Promise.all([
      fetchMemoryOverview(bot.id),
      fetchMemoryJournal(bot.id),
    ]);
    setOverview(nextOverview);
    setLendingReview(nextOverview.lendingReview ?? null);
    setJournal(nextJournal);
    if (openPath) {
      const doc = await fetchMemoryDoc(bot.id, openPath);
      if (!latest()) return;
      setEditing((shown) => (shown !== editing ? shown : fromDoc(doc)));
    }
  };

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setError(null);
    const keepDraft = editing?.dirty === true;
    refresh(keepDraft ? undefined : (editing?.path ?? MEMORY_INDEX)).catch((e: unknown) => {
      if (!cancelled) setError(errorText(e));
    });
    return () => {
      cancelled = true;
    };
  }, [active, bot.id]);

  const open = async (path: string) => {
    if (saving) return;
    setError(null);
    setConflict(null);
    const latest = startRead();
    opening.current += 1;
    try {
      const doc = await fetchMemoryDoc(bot.id, path);
      if (!latest()) return;
      setEditing((shown) => (shown !== editing && shown?.dirty ? shown : fromDoc(doc)));
    } catch (e) {
      setError(errorText(e));
      if (!editing) await fetchMemoryDoc(bot.id, MEMORY_INDEX).then((doc) => setEditing((shown) => shown ?? fromDoc(doc)), () => {});
    } finally {
      opening.current -= 1;
    }
  };

  const showStored = (path: string, text: string, hash: string) =>
    setEditing((shown) => (shown === editing && shown?.path === path && !shown.dirty ? fromDoc({ path, text, hash }) : shown));

  const save = async (expectedHash: string | undefined) => {
    if (!editing) return;
    dropPendingReads();
    setSaving(true);
    setError(null);
    let { text, base } = editing;
    const showWhatIsSent = (hash: string) =>
      setEditing((shown) => (shown?.path === editing.path ? { ...shown, text, base, hash } : shown));
    try {
      let result = await saveMemoryDoc(bot.id, editing.path, text, expectedHash);
      for (let retry = 0; !result.ok && isLog(editing.path) && retry < 3; retry++) {
        const merged = keepAppended(text, { base, unanswered: editing.unanswered }, result.current);
        if (merged === null) break;
        if (merged === result.current) {
          const doc = { path: editing.path, text: merged, hash: result.currentHash, exists: true };
          result = { ok: true, doc, overview: await fetchMemoryOverview(bot.id) };
          break;
        }
        [text, base] = [merged, result.current];
        showWhatIsSent(result.currentHash);
        result = await saveMemoryDoc(bot.id, editing.path, text, result.currentHash);
      }
      if (!result.ok) {
        setConflict({ path: editing.path, current: result.current, currentHash: result.currentHash });
        return;
      }
      setConflict(null);
      setSavedDraft(null);
      setEditing((shown) => (shown?.path === editing.path ? { ...shown, text: result.doc.text, hash: result.doc.hash, base: result.doc.text, unanswered: undefined, dirty: false } : shown));
      setOverview(result.overview);
      setJournal(await fetchMemoryJournal(bot.id));
    } catch (e) {
      setEditing((shown) => (shown?.path === editing.path ? { ...shown, unanswered: [...(shown.unanswered ?? []), text] } : shown));
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const reloadFromConflict = () => {
    if (!conflict || !editing) return;
    setSavedDraft(editing.text);
    setEditing({ ...editing, text: conflict.current, hash: conflict.currentHash, base: conflict.current, unanswered: undefined, dirty: false });
    setConflict(null);
  };

  const remove = async (file: MemoryFileInfo) => {
    if (!window.confirm(t("memory.confirmDelete", { name: file.name }))) return;
    setError(null);
    try {
      const { overview: next } = await deleteMemoryDoc(bot.id, file.path);
      setOverview(next);
      setJournal(await fetchMemoryJournal(bot.id));
      setEditing((shown) => (shown?.path === file.path ? null : shown));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const createTopic = async () => {
    if (saving) return;
    const name = topicFileName(newTopic);
    if (!name) {
      setError(t("memory.topicNameError"));
      return;
    }
    setNewTopic("");
    await open(`memory/${name}`);
    setEditing((current) => (current?.path === `memory/${name}` ? { ...current, dirty: true, text: current.text || topicTemplate(name) } : current));
  };

  const revert = async (row: MemoryJournalRow) => {
    setReverting(row.id);
    setError(null);
    setNotice(null);
    setUndoRefused(null);
    try {
      const result = await revertMemoryChange(bot.id, row.id);
      setOverview(result.overview);
      setJournal(await fetchMemoryJournal(bot.id));
      if (editing?.path === row.path && !editing.dirty) {
        showStored(row.path, result.text, result.hash);
      }
      setNotice(t("memory.undone", { path: row.path }));
    } catch (e) {
      setUndoRefused({ id: row.id, message: errorText(e) });
    } finally {
      setReverting(null);
    }
  };

  const openLocation = async (target: "obsidian" | "folder") => {
    setError(null);
    setNotice(null);
    try {
      await openMemoryLocation(bot.id, target);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggleUpkeep = () => {
    const enabled = bot.memoryUpkeep === false;
    dispatch({ type: "updateBot", botId: bot.id, patch: { memoryUpkeep: enabled } });
  };

  const toggleRooms = async () => {
    if (roomsSaving) return;
    setRoomsSaving(true);
    setRoomsError("");
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ features: { roomMemoryCapture: !learnFromRooms } }),
      });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setRoomsError(cause instanceof Error ? cause.message : t("memory.learnFromRooms.error"));
    } finally {
      setRoomsSaving(false);
    }
  };

  const tidyNow = async () => {
    setTidying(true);
    setError(null);
    setNotice(null);
    try {
      const { report, overview: next } = await tidyMemoryNow(bot.id);
      setOverview(next);
      const [nextJournal] = await Promise.all([fetchMemoryJournal(bot.id), upkeep.reload()]);
      setJournal(nextJournal);
      if (editing && !editing.dirty) {
        const doc = await fetchMemoryDoc(bot.id, editing.path);
        showStored(doc.path, doc.text, doc.hash);
      }
      setNotice(`${localizedTidySummary(report)}.${report.note ? ` ${report.note}` : ""}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setTidying(false);
    }
  };

  const home = capabilities.host.homeDir;

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl bg-card p-4">
        <div className="text-[15px] font-medium text-ink">{t("memory.title")}</div>
        <label className="mt-3 flex items-center gap-2 text-[13px] text-ink">
          <input type="checkbox" checked={bot.memoryEnabled !== false} disabled={bot.busy} onChange={(event) => onToggle(event.target.checked)} />
          {t("memory.enable")}
        </label>
        <p className="mt-1 text-[13px] text-ink-secondary">
          {t("memory.enableHelp")}
          {bot.busy ? ` ${t("memory.busyHelp")}` : ""}
        </p>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">
          {t("memory.notesHelp")}
        </p>
        {overview && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary" title={overview.workspacePath}>
              {placed ? overview.workspacePath : shortPath(overview.workspacePath, home)}
            </span>
            {/* A bot of another place keeps its notes on that place's own disk, which no app here opens. */}
            {!placed && overview.canOpenHere === true && <>
              <button type="button" className={buttonCls} onClick={() => void openLocation("obsidian")}>
                {t("memory.openObsidian")}
              </button>
              <button type="button" className={cn(buttonCls, "inline-flex items-center gap-1.5")} onClick={() => void openLocation("folder")}>
                <FolderOpen size={14} />
                {t("memory.showFileManager")}
              </button>
            </>}
          </div>
        )}
      </div>

      <ThreadMemoryCard bot={bot} />

      {lendingReview && (
        <LendingReviewNotice
          changed={lendingReview.changed}
          stale={lendingReviewStale}
          busy={reviewing}
          onReviewed={() => {
            setReviewing(true);
            markMemoryReviewed(bot.id, lendingReview.token)
              .then(() => { setLendingReview(null); setLendingReviewStale(false); })
              .catch((e: unknown) => {
                if (e instanceof ApiError && e.status === 409) {
                  setLendingReviewStale(true);
                  return refresh();
                }
                setError(errorText(e));
              })
              .finally(() => setReviewing(false));
          }}
        />
      )}

      {overview && <MemoryGauge index={overview.index} />}

      {bot.memoryEnabled !== false && <MemoryUpkeepCard
        enabled={bot.memoryUpkeep !== false}
        status={upkeep.status}
        tidying={tidying}
        onToggle={toggleUpkeep}
        onTidy={() => void tidyNow()}
        rooms={placed ? undefined : { enabled: learnFromRooms, saving: roomsSaving, error: roomsError, onToggle: () => void toggleRooms() }}
        aboutMe={advanced ? { enabled: bot.memoryLearnAboutMe !== false, onToggle: () => dispatch({ type: "updateBot", botId: bot.id, patch: { memoryLearnAboutMe: bot.memoryLearnAboutMe === false } }) } : undefined}
        model={active && bot.memoryUpkeep !== false
          ? <MemoryModelSetting key={bot.id} bot={bot} upkeep={upkeep} className="mt-3 border-t border-hairline/40" /> : undefined}
      />}

      {editing && (
        <div className="rounded-xl bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[13px] text-ink">{editing.path}</span>
            {editing.path !== MEMORY_INDEX && (
              <button type="button" className={quietButtonCls} disabled={saving} onClick={() => void open(MEMORY_INDEX)}>
                {t("memory.backToIndex")}
              </button>
            )}
          </div>
          {conflict?.path === editing.path && (
            <ConflictNotice
              botName={bot.name}
              busy={saving}
              onReload={reloadFromConflict}
              onOverwrite={isLog(editing.path) ? undefined : () => void save(conflict.currentHash)}
            />
          )}
          <textarea
            className={cn(inputCls, "mt-2 min-h-[200px] resize-y font-mono text-[13px] leading-relaxed")}
            value={editing.text}
            readOnly={saving}
            placeholder={
              editing.path === MEMORY_INDEX
                ? t("memory.indexPlaceholder")
                : t("memory.notePlaceholder")
            }
            aria-label={editing.path === MEMORY_INDEX ? t("memory.botMemory") : t("memory.fileLabel", { path: editing.path })}
            onChange={(e) => setEditing({ ...editing, text: e.target.value, dirty: true })}
          />
          <div className="mt-2 flex items-center gap-3">
            <button type="button" onClick={() => void save(editing.hash)} disabled={saving || !editing.dirty} className={buttonCls}>
              {saving ? t("memory.saving") : t("memory.save")}
            </button>
            {editing.dirty && (
              <button type="button" className={quietButtonCls} disabled={saving} onClick={() => void open(editing.path)}>
                {t("memory.discard")}
              </button>
            )}
          </div>
          {savedDraft !== null && (
            <div className="mt-3">
              <div className="mb-1 text-[12px] text-ink-secondary">{t("memory.unsavedDraft")}</div>
              <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline/40 bg-inset p-3 font-mono text-[12px] leading-relaxed text-ink">
                {savedDraft}
              </pre>
              <button type="button" className={cn(quietButtonCls, "mt-1")} onClick={() => setSavedDraft(null)}>
                {t("memory.dismissDraft")}
              </button>
            </div>
          )}
        </div>
      )}

      {overview && (
        <div className="rounded-xl bg-card p-4">
          <MemoryFileRows
            title={t("memory.topicFiles")}
            hint={t("memory.topicFilesHint")}
            files={overview.topics}
            selected={editing?.path}
            busy={saving}
            onOpen={(file) => void open(file.path)}
            onDelete={(file) => void remove(file)}
          />
          <div className="mt-3 flex items-center gap-2">
            <input
              className={cn(inputCls, "py-1.5 text-[13px]")}
              value={newTopic}
              placeholder={t("memory.newTopicPlaceholder")}
              aria-label={t("memory.newTopicLabel")}
              onChange={(e) => setNewTopic(e.target.value)}
              onKeyDown={(e) => {
                if (imeComposing(e.nativeEvent)) return;
                if (e.key === "Enter") void createTopic();
              }}
            />
            <button type="button" className={buttonCls} disabled={saving || !newTopic.trim()} onClick={() => void createTopic()}>
              {t("memory.newTopic")}
            </button>
          </div>
          {overview.logs.length > 0 && (
            <div className="mt-4">
              <MemoryFileRows
                title={t("memory.dailyLogs")}
                hint={t("memory.dailyLogsHint")}
                files={overview.logs}
                selected={editing?.path}
                busy={saving}
                onOpen={(file) => void open(file.path)}
                onDelete={(file) => void remove(file)}
              />
            </div>
          )}
        </div>
      )}

      <div className="rounded-xl bg-card p-4">
        <div className="text-[15px] font-medium text-ink">{t("memory.changes")}</div>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">
          {t("memory.changesHelpOneChange")}
        </p>
        <div className="mt-3">
          <MemoryJournalList rows={journal} botName={bot.name} reverting={reverting} refused={undoRefused} onRevert={(row) => void revert(row)} />
        </div>
      </div>

      {notice && <div className="text-[13px] text-ink-secondary">{notice}</div>}
      {error && <div className="text-[13px] text-danger">{error}</div>}
    </div>
  );
}

export function topicTemplate(fileName: string): string {
  const title = fileName.replace(/\.md$/, "");
  return `---\ntitle: ${title}\ndescription: \naliases: []\n---\n\n`;
}


export function MemoryUpkeepCard({
  enabled,
  status,
  tidying,
  onToggle,
  onTidy,
  rooms,
  aboutMe,
  model,
}: {
  enabled: boolean;
  status: UpkeepStatus | null;
  tidying: boolean;
  onToggle: () => void;
  onTidy: () => void;
  rooms?: { enabled: boolean; saving: boolean; error: string; onToggle: () => void };
  aboutMe?: { enabled: boolean; onToggle: () => void };
  model?: ReactNode;
}) {
  return (
    <div className="rounded-xl bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[15px] font-medium text-ink">{t("memory.upkeep.title")}</div>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{t("memory.upkeep.help")}</p>
        </div>
        <Switch checked={enabled} aria-label={t("memory.upkeep.title")} onClick={onToggle} />
      </div>
      {model}
      {enabled && rooms && (
        <div className="mt-3 flex items-start justify-between gap-3 border-t border-hairline/40 pt-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink">{t("memory.learnFromRooms.title")}</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-ink-secondary">{t("memory.learnFromRooms.subtitle")}</p>
            {status && !status.modelSteps && (
              <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{t("memory.learnFromRooms.noModelSteps")}</p>
            )}
            {rooms.error && <p role="alert" className="mt-1 text-[13px] text-danger">{rooms.error}</p>}
          </div>
          <Switch
            checked={rooms.enabled}
            aria-label={t("memory.learnFromRooms.title")}
            disabled={rooms.saving}
            onClick={rooms.onToggle}
            className="disabled:cursor-wait disabled:opacity-50"
          />
        </div>
      )}
      {enabled && aboutMe && (
        <div className="mt-3 flex items-start justify-between gap-3 border-t border-hairline/40 pt-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink">{t("memory.learnAboutMe.title")}</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-ink-secondary">{t("memory.learnAboutMe.subtitle")}</p>
          </div>
          <Switch checked={aboutMe.enabled} aria-label={t("memory.learnAboutMe.title")} onClick={aboutMe.onToggle} />
        </div>
      )}
      {enabled && status && !status.modelSteps && (
        <p className="mt-2 text-[13px] text-ink-secondary">{t("memory.upkeep.noModelSteps")}</p>
      )}
      {enabled && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" className={buttonCls} disabled={tidying} onClick={onTidy}>
            {tidying ? t("memory.upkeep.tidying") : t("memory.upkeep.tidyNow")}
          </button>
          <span className="text-[13px] text-ink-secondary">
            {status?.lastTidy ? t("memory.upkeep.lastTidy", { time: localizedRelativeTime(status.lastTidy.at, activeLocale()), summary: localizedTidySummary(status.lastTidy).toLowerCase() }) : t("memory.upkeep.notTidied")}
            {status?.lastCapture && noticedCount(status.lastCapture) ? ` ${t(noticedCount(status.lastCapture) === 1 ? "memory.upkeep.lastNoticed.one" : "memory.upkeep.lastNoticed.many", { count: noticedCount(status.lastCapture), time: localizedRelativeTime(status.lastCapture.at, activeLocale()) })}` : ""}
          </span>
        </div>
      )}
      {enabled && status?.lastTidy?.overBudget && (
        <p role="status" className="mt-2 text-[13px] text-danger">{t("memory.upkeep.overBudget")}</p>
      )}
    </div>
  );
}

export function MemoryGauge({ index }: { index: MemoryCapacity }) {
  const status = capacityStatus(index);
  const fill = status.level === "over" ? "bg-danger" : status.level === "near" ? "bg-warning" : "bg-accent";
  return (
    <div className={cn("min-w-0 rounded-xl p-4", status.level === "over" ? "border border-danger/30 bg-danger/10" : "bg-card")}>
      <div className="flex min-w-0 flex-col gap-1 text-[13px]">
        <span className="font-medium text-ink">{t("memory.capacity.title")}</span>
        <span className={cn("text-[12px] leading-snug", status.level === "over" ? "text-danger" : "text-ink-secondary")}>
          {t("memory.capacity.summary", { lines: index.lines, maxLines: index.maxLines, bytes: formatBytes(index.bytes), maxBytes: formatBytes(index.maxBytes) })}
        </span>
      </div>
      {/* One label column as wide as the longer label, so a long word never clips and both bars start together. */}
      <div className="mt-2 grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-2 text-[12px] text-ink-secondary">
        <GaugeBar label={t("memory.capacity.lines")} share={status.lineShare} fill={fill} />
        <GaugeBar label={t("memory.capacity.size")} share={status.byteShare} fill={fill} />
      </div>
      <p className={cn("mt-2 text-[13px] leading-relaxed", status.level === "over" ? "text-danger" : "text-ink-secondary")}>
        {status.warning ?? t("memory.capacity.sentence", { lines: index.lines, maxLines: index.maxLines, bytes: formatBytes(index.bytes), maxBytes: formatBytes(index.maxBytes), maxLoaded: index.maxLines })}
      </p>
      {status.warning && <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("memory.capacity.sentence", { lines: index.lines, maxLines: index.maxLines, bytes: formatBytes(index.bytes), maxBytes: formatBytes(index.maxBytes), maxLoaded: index.maxLines })}</p>}
    </div>
  );
}

function GaugeBar({ label, share, fill }: { label: string; share: number; fill: string }) {
  const width = `${Math.min(100, Math.round(share * 100))}%`;
  return (
    <>
      <span>{label}</span>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-inset"
        role="meter"
        aria-label={t("memory.capacity.used", { label })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.round(share * 100))}
      >
        <div className={cn("h-full rounded-full", fill)} style={{ width }} />
      </div>
    </>
  );
}

export function ConflictNotice({
  botName,
  busy,
  onReload,
  onOverwrite,
}: {
  botName: string;
  busy: boolean;
  onReload: () => void;
  onOverwrite?: () => void;
}) {
  return (
    <div className="mt-2 rounded-lg border border-warning/25 bg-warning/10 p-3 text-[13px] leading-relaxed text-ink">
      <div className="font-medium">{t("memory.conflict.title", { name: botName })}</div>
      <div className="mt-0.5 text-ink-secondary">
        {t(onOverwrite ? "memory.conflict.help" : "memory.conflict.logHelp", { name: botName })}
      </div>
      <div className="mt-2 flex gap-2">
        <button type="button" className={buttonCls} disabled={busy} onClick={onReload}>
          {t("memory.reload")}
        </button>
        {onOverwrite && (
          <button type="button" className={buttonCls} disabled={busy} onClick={onOverwrite}>
            {t("memory.overwrite")}
          </button>
        )}
      </div>
    </div>
  );
}

export function MemoryFileRows({
  title,
  hint,
  files,
  selected,
  busy,
  onOpen,
  onDelete,
}: {
  title: string;
  hint: string;
  files: MemoryFileInfo[];
  selected?: string;
  busy?: boolean;
  onOpen: (file: MemoryFileInfo) => void;
  onDelete: (file: MemoryFileInfo) => void;
}) {
  return (
    <div>
      <div className="text-[12px] font-medium text-ink-secondary">{title}</div>
      <div className="mt-0.5 text-[12px] text-ink-secondary">{hint}</div>
      {files.length === 0 ? (
        <div className="mt-2 text-[13px] text-ink-secondary">{t("memory.noneYet")}</div>
      ) : (
        <div className="mt-2 overflow-hidden rounded-lg border border-hairline/40">
          {files.map((file) => (
            <div
              key={file.path}
              className={cn(
                "flex items-center gap-2 border-b border-hairline/40 px-3 py-2 last:border-b-0",
                selected === file.path ? "bg-control/60" : "hover:bg-control/40",
              )}
            >
              <button type="button" disabled={busy} onClick={() => onOpen(file)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <FileText size={14} className="shrink-0 text-ink-secondary" />
                <span className="truncate font-mono text-[13px] text-ink">{file.name}</span>
                <span className="shrink-0 text-[12px] text-ink-secondary">
                  {formatBytes(file.bytes)} · {localizedRelativeTime(file.modifiedAt, activeLocale())}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onDelete(file)}
                aria-label={t("memory.deleteFile", { name: file.name })}
                title={t("memory.delete")}
                className="shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-danger"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function MemoryJournalList({
  rows,
  botName,
  reverting,
  refused,
  onRevert,
  now = Date.now(),
}: {
  rows: MemoryJournalRow[] | null;
  botName: string;
  reverting: string | null;
  refused?: { id: string; message: string } | null;
  onRevert: (row: MemoryJournalRow) => void;
  now?: number;
}) {
  useMinuteTick();
  if (!rows) return <div className="text-[13px] text-ink-secondary">{t("memory.loading")}</div>;
  if (rows.length === 0) return <div className="text-[13px] text-ink-secondary">{t("memory.noChanges")}</div>;
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row) => {
        const source = journalSource(row);
        const sourceKey = journalSourceKey(row);
        return (
          <div key={row.id} className="rounded-lg bg-inset px-3 py-2">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink">
                <span>{localizedJournalSummary(row, botName)}</span>
                {" · "}
                <span className="text-ink-secondary">{localizedRelativeTime(row.at, activeLocale(), now)}</span>
                {source && (
                  <>
                    {" · "}
                    <span className="text-ink-secondary">{sourceKey ? t(sourceKey, row.threadTitle ? { title: row.threadTitle } : undefined) : source}</span>
                  </>
                )}
              </div>
              {row.canRevert ? (
                <button
                  type="button"
                  disabled={reverting !== null}
                  onClick={() => onRevert(row)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-accent/10 disabled:opacity-50"
                >
                  <RotateCcw size={12} />
                  {reverting === row.id ? t("memory.undoing") : t("memory.undo")}
                </button>
              ) : (
                <span className="shrink-0 text-[12px] text-ink-secondary" title={row.revertUnavailableReason}>
                  {t("memory.cantUndo")}
                </span>
              )}
            </div>
            {refused?.id === row.id && <p role="alert" className="mt-1 text-[13px] text-danger">{refused.message}</p>}
            {row.diff && (
              <details className="mt-1">
                <summary className="cursor-pointer text-[12px] text-ink-secondary">
                  +{row.added} −{row.removed} · {t("memory.showChanged")}
                </summary>
                <pre className="mt-1 max-h-[240px] overflow-auto whitespace-pre-wrap rounded-md bg-card p-2 font-mono text-[12px] leading-relaxed text-ink">
                  {row.diff}
                </pre>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
