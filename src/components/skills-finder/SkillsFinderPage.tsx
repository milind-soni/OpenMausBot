import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";

import { filterableDepartments } from "@/lib/department-filter";
import { t } from "@/lib/i18n";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { LinkedSkillFolder, PluginReview, WorkspaceSkillItem, WorkspaceSkillsSnapshot } from "../../../shared/workspace-skills";
import { Layer } from "../Layer";
import { ToolPage } from "../ToolPageShell";
import {
  addLinkedFolderApi,
  copyExternalSkillApi,
  createWorkspaceSkillApi,
  deletePluginApi,
  deleteSkillFileApi,
  deleteSkillItemApi,
  duplicateSkillItemApi,
  fetchWorkspaceSkills,
  importWorkspaceSkillsApi,
  patchSkillItemApi,
  removeLinkedFolderApi,
  togglePluginApi,
  writeSkillFileApi,
  type ImportSkillsInput,
} from "./finder-api";
import { classifyPastedText, readDropEventPayloads, readFileListPayloads, type DroppedSkillPayload } from "./finder-drop";
import {
  BOT_DRAG_MIME,
  breadcrumbsForLocation,
  filterAndSortSkills,
  foldersForLocation,
  isWritableLocation,
  nextScopeForTransfer,
  parentLocation,
  sameLocation,
  scopeForLocation,
  scopeSummaryLabel,
  SKILL_DRAG_MIME,
  skillsForLocation,
  type FinderBaseLocation,
  type FinderFolderEntry,
  type FinderLocation,
  type FinderSortDir,
  type FinderSortKey,
  type FinderViewMode,
} from "./finder-model";
import { FinderCanvas } from "./FinderCanvas";
import { FinderContextMenu, type FinderMenuState } from "./FinderContextMenu";
import { FinderInspector } from "./FinderInspector";
import { FinderPathBar } from "./FinderPathBar";
import { FinderQuickPrompt, type QuickPromptKind } from "./FinderQuickPrompt";
import { FinderSidebar } from "./FinderSidebar";
import { FinderToolbar } from "./FinderToolbar";
import { PluginReviewDialog } from "./PluginReviewDialog";
import { useFinderKeyboard } from "./useFinderKeyboard";

const VIEW_PREF_KEY = "omb-skills-finder-view";
const FINDER_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif';
const EMPTY_SNAPSHOT: WorkspaceSkillsSnapshot = { skills: [], computerLocations: [], linkedFolders: [], localAvailable: false };

interface ClipboardState {
  mode: "copy" | "cut";
  ids: string[];
  from: FinderBaseLocation;
}

interface UndoEntry {
  label: string;
  undo: () => Promise<void>;
}

function readViewPref(): FinderViewMode {
  try {
    return localStorage.getItem(VIEW_PREF_KEY) === "icons" ? "icons" : "list";
  } catch {
    return "list";
  }
}

export function SkillsFinderPage({ initialBotId }: { initialBotId?: string | null }) {
  const { bots, sections } = useStoreSelector((s) => ({ bots: s.bots, sections: s.sections }), sameFields);
  const dispatch = useStoreDispatch();
  const visibleBots = useMemo(() => bots.filter((b) => !b.hidden), [bots]);
  const departments = useMemo(
    () => filterableDepartments(bots, [...new Set([...(sections ?? []), ...bots.flatMap((b) => (b.section ? [b.section] : []))])]).names,
    [bots, sections],
  );

  const initialLoc: FinderLocation = initialBotId ? { kind: "bot", botId: initialBotId } : { kind: "all-bots" };
  const [history, setHistory] = useState<FinderLocation[]>([initialLoc]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const location = history[historyIndex] ?? { kind: "all-bots" };

  const [snapshot, setSnapshot] = useState<WorkspaceSkillsSnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [statusNotice, setStatusNotice] = useState("");
  const [undoEntry, setUndoEntry] = useState<UndoEntry | null>(null);

  const [viewMode, setViewMode] = useState<FinderViewMode>(readViewPref);
  const [sortKey, setSortKey] = useState<FinderSortKey>("name");
  const [sortDir, setSortDir] = useState<FinderSortDir>("asc");
  const [query, setQuery] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [startEditingNew, setStartEditingNew] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectedFile, setSelectedFile] = useState("SKILL.md");
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<FinderMenuState | null>(null);
  const [prompt, setPrompt] = useState<QuickPromptKind | null>(null);
  const [promptError, setPromptError] = useState("");
  const [pluginReviews, setPluginReviews] = useState<Array<{ review: PluginReview; input: ImportSkillsInput }>>([]);

  const searchRef = useRef<HTMLInputElement>(null);
  const filePickerRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      setSnapshot(await fetchWorkspaceSkills(signal));
      setStatusError("");
    } catch (cause) {
      if (signal?.aborted) return;
      setStatusError(cause instanceof Error ? cause.message : t("skills.library.loadError"));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (!initialBotId) return;
    const next: FinderLocation = { kind: "bot", botId: initialBotId };
    setHistory([next]);
    setHistoryIndex(0);
    setSelectedIds(new Set());
  }, [initialBotId]);

  const setView = (mode: FinderViewMode) => {
    setViewMode(mode);
    try { localStorage.setItem(VIEW_PREF_KEY, mode); } catch {}
  };

  const navigate = useCallback((next: FinderLocation) => {
    setContextMenu(null);
    setRenamingId(null);
    setHistory((prev) => {
      const current = prev[historyIndex];
      if (current && sameLocation(current, next)) return prev;
      const truncated = prev.slice(0, historyIndex + 1);
      return [...truncated, next];
    });
    setHistoryIndex((idx) => {
      const current = history[idx];
      return current && sameLocation(current, next) ? idx : idx + 1;
    });
    if (next.kind === "skill") {
      setSelectedIds(new Set([next.skillId]));
      setSelectedFile("SKILL.md");
    } else {
      setSelectedIds(new Set());
      setSelectedFile("SKILL.md");
    }
  }, [history, historyIndex]);

  const goBack = useCallback(() => {
    if (historyIndex > 0) {
      setHistoryIndex((i) => i - 1);
      setSelectedIds(new Set());
    }
  }, [historyIndex]);

  const goForward = useCallback(() => {
    if (historyIndex < history.length - 1) {
      setHistoryIndex((i) => i + 1);
      setSelectedIds(new Set());
    }
  }, [historyIndex, history.length]);

  const goUp = useCallback(() => {
    const parent = parentLocation(location, visibleBots);
    if (parent) navigate(parent);
  }, [location, visibleBots, navigate]);

  const scopeLabels = useMemo(() => ({
    allBots: t("skillsFinder.allBots"),
    none: t("skillsFinder.unassigned"),
    botCount: (count: number) => t("skillsFinder.botCount", { count }),
    deptCount: (count: number) => t("skillsFinder.deptCount", { count }),
  }), []);


  const formatScope = useCallback(
    (skill: WorkspaceSkillItem) => scopeSummaryLabel(skill, visibleBots, scopeLabels, snapshot.devices ?? []),
    [visibleBots, scopeLabels, snapshot.devices],
  );

  const folders = useMemo<FinderFolderEntry[]>(() => {
    const all = foldersForLocation(location, snapshot, departments, visibleBots, {
      allBots: t("skillsFinder.allBots"),
      workspaceSubtitle: t("skillsFinder.workspaceSubtitle"),
      departmentSubtitle: t("skillsFinder.departmentSubtitle"),
      botSubtitle: t("skillsFinder.botSubtitle"),
      deviceSubtitle: t("skillsFinder.deviceSubtitle"),
    });
    const q = query.trim().toLowerCase();
    return q ? all.filter((f) => f.label.toLowerCase().includes(q) || f.subtitle.toLowerCase().includes(q)) : all;
  }, [location, snapshot, departments, visibleBots, query]);

  const visibleSkills = useMemo(() => {
    const raw = skillsForLocation(location, snapshot, visibleBots);
    return filterAndSortSkills(raw, query, sortKey, sortDir, formatScope);
  }, [location, snapshot, visibleBots, query, sortKey, sortDir, formatScope]);

  const activeSkill = useMemo(() => {
    if (location.kind === "skill") return snapshot.skills.find((s) => s.id === location.skillId) ?? null;
    if (selectedIds.size === 1) {
      const only = [...selectedIds][0]!;
      return snapshot.skills.find((s) => s.id === only) ?? null;
    }
    return null;
  }, [location, selectedIds, snapshot.skills]);

  const breadcrumbs = useMemo(
    () => breadcrumbsForLocation(location, snapshot, visibleBots, { root: t("skillsFinder.title"), allBots: t("skillsFinder.allBots") }),
    [location, snapshot, visibleBots],
  );

  const botContextId = location.kind === "bot"
    ? location.botId
    : location.kind === "skill" && location.parent.kind === "bot"
      ? location.parent.botId
      : undefined;

  const isEnabledHere = useCallback((skill: WorkspaceSkillItem) => {
    if (botContextId && (skill.origin === "workspace" || skill.origin === "linked" || skill.origin === "library")) {
      return skill.enabled && !skill.botOff.includes(botContextId);
    }
    return skill.enabled;
  }, [botContextId]);

  const notice = useCallback((message: string, undo?: UndoEntry) => {
    setStatusError("");
    setStatusNotice(message);
    setUndoEntry(undo ?? null);
  }, []);

  const handleSort = (key: FinderSortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortKey(key); setSortDir("asc"); }
  };

  const handleSelect = (id: string, multi: boolean, range: boolean) => {
    setSelectedIds((prev) => {
      if (range && prev.size > 0) {
        const ordered = visibleSkills.map((s) => s.id);
        const last = [...prev].at(-1)!;
        const a = ordered.indexOf(last);
        const b = ordered.indexOf(id);
        if (a >= 0 && b >= 0) {
          const [start, end] = a < b ? [a, b] : [b, a];
          return new Set([...prev, ...ordered.slice(start, end + 1)]);
        }
      }
      if (multi) {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }
      return new Set([id]);
    });
    setSelectedFile("SKILL.md");
  };

  const openSkill = (skill: WorkspaceSkillItem) => {
    const parent: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
    navigate({ kind: "skill", skillId: skill.id, parent });
  };

  const toggleSkill = async (skill: WorkspaceSkillItem) => {
    if (skill.origin === "computer" || skill.origin === "library") return;
    const nextEnabled = !isEnabledHere(skill);
    try {
      if (botContextId && (skill.origin === "workspace" || skill.origin === "linked")) {
        await patchSkillItemApi(skill.id, { botToggle: { botId: botContextId, enabled: nextEnabled } });
      } else {
        await patchSkillItemApi(skill.id, { enabled: nextEnabled });
      }
      await refresh();
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    }
  };

  const handleUpdateScope = async (skill: WorkspaceSkillItem, nextScope: WorkspaceSkillItem["scope"]) => {
    if (busy || skill.readOnly || skill.origin !== "workspace") return;
    const prevScope = skill.scope;
    setBusy(true);
    setStatusError("");
    try {
      await patchSkillItemApi(skill.id, { scope: nextScope });
      await refresh();
      const msg = t("skillsFinder.notice.scopeUpdated", { name: skill.name });
      notice(msg, { label: msg, undo: async () => { await patchSkillItemApi(skill.id, { scope: prevScope }); await refresh(); } });
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setBusy(false);
    }
  };

  const transferSkills = useCallback(async (
    ids: readonly string[],
    target: FinderBaseLocation,
    mode: "copy" | "cut",
    source?: FinderBaseLocation,
  ) => {
    if (!ids.length || !isWritableLocation(target)) return;
    setBusy(true);
    setStatusError("");
    const undoSteps: Array<() => Promise<void>> = [];
    let movedCount = 0;
    try {
      for (const id of ids) {
        const item = snapshot.skills.find((s) => s.id === id);
        if (!item) continue;
        if (item.origin === "workspace") {
          const prevScope = item.scope;
          const nextScope = nextScopeForTransfer(item.scope, target, mode, source);
          await patchSkillItemApi(item.id, { scope: nextScope });
          undoSteps.push(async () => { await patchSkillItemApi(item.id, { scope: prevScope }); });
          movedCount++;
        } else {
          const created = await copyExternalSkillApi({
            sourceId: item.id,
            scope: scopeForLocation(target),
            move: mode === "cut" && item.origin === "bot",
          });
          undoSteps.push(async () => { await deleteSkillItemApi(created.id); });
          movedCount++;
        }
      }
      if (mode === "cut") setClipboard(null);
      await refresh();
      if (movedCount > 0) {
        const msg = mode === "cut"
          ? t("skillsFinder.notice.moved", { count: movedCount })
          : t("skillsFinder.notice.copied", { count: movedCount });
        notice(msg, undoSteps.length ? {
          label: msg,
          undo: async () => {
            for (const step of undoSteps) await step();
            await refresh();
          },
        } : undefined);
      }
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setBusy(false);
    }
  }, [snapshot.skills, refresh, notice]);

  const showAdded = useCallback((added: readonly WorkspaceSkillItem[]) => {
    if (!added.length) return;
    setSelectedIds(new Set([added[0]!.id]));
    setInspectorOpen(true);
    notice(added.length === 1
      ? t("skillsFinder.notice.importedOne", { name: added[0]!.name })
      : t("skillsFinder.notice.importedMany", { count: added.length }));
  }, [notice]);

  const importPayloads = useCallback(async (payloads: readonly DroppedSkillPayload[], target: FinderBaseLocation) => {
    if (!payloads.length) return;
    setBusy(true);
    setStatusError("");
    const scope = scopeForLocation(target);
    const added: WorkspaceSkillItem[] = [];
    try {
      for (const payload of payloads) {
        const input: ImportSkillsInput = payload.kind === "archive"
          ? { archiveBase64: payload.archiveBase64, filename: payload.filename, scope }
          : { files: payload.files, scope };
        const { skills, plugin } = await importWorkspaceSkillsApi(input);
        if (plugin) setPluginReviews((waiting) => [...waiting, { review: plugin, input }]);
        added.push(...skills);
      }
      await refresh();
      showAdded(added);
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  }, [refresh, showAdded]);

  const pluginReview = pluginReviews[0];
  const closePluginReview = () => {
    setPromptError("");
    setPluginReviews((waiting) => waiting.slice(1));
  };

  const addReviewedPlugin = async () => {
    if (!pluginReview) return;
    setBusy(true);
    setPromptError("");
    try {
      const { skills, errors } = await importWorkspaceSkillsApi({ ...pluginReview.input, pluginDigest: pluginReview.review.digest });
      closePluginReview();
      await refresh();
      showAdded(skills);
      if (errors.length) setStatusError(errors.join("; "));
    } catch (cause) {
      setPromptError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePlugin = async (name: string, enabled: boolean) => {
    if (!botContextId) return;
    setBusy(true);
    try {
      await togglePluginApi(name, botContextId, enabled);
      await refresh();
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setBusy(false);
    }
  };

  const handleRemovePlugin = async (name: string) => {
    setBusy(true);
    try {
      await deletePluginApi(name);
      if (location.kind === "skill") navigate(location.parent);
      setSelectedIds(new Set());
      await refresh();
      notice(t("skillsFinder.notice.removedOne", { name }));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.remove"));
    } finally {
      setBusy(false);
    }
  };

  const handleMoveBotToDepartment = useCallback((botId: string, nextDepartment: string) => {
    const bot = visibleBots.find((b) => b.id === botId);
    if (!bot) return;
    const prevDepartment = bot.section ?? "";
    if (prevDepartment === nextDepartment) return;
    dispatch({ type: "updateBot", botId, patch: { section: nextDepartment } });
    notice(
      nextDepartment
        ? t("skillsFinder.notice.botMoved", { bot: bot.name, department: nextDepartment })
        : t("skillsFinder.notice.botUnassigned", { bot: bot.name, department: prevDepartment }),
      {
        label: t("common.undo"),
        undo: async () => {
          dispatch({ type: "updateBot", botId, patch: { section: prevDepartment } });
        },
      },
    );
  }, [visibleBots, dispatch, notice]);

  const handleDropOnTarget = useCallback(async (target: FinderBaseLocation, e: DragEvent) => {
    const rawBot = e.dataTransfer.getData(BOT_DRAG_MIME);
    if (rawBot) {
      try {
        const parsed = JSON.parse(rawBot) as { botId: string };
        if (parsed.botId) {
          if (target.kind === "department") handleMoveBotToDepartment(parsed.botId, target.department);
          else if (target.kind === "root" || target.kind === "all-bots") handleMoveBotToDepartment(parsed.botId, "");
        }
      } catch {}
      return;
    }
    const rawSkill = e.dataTransfer.getData(SKILL_DRAG_MIME);
    if (rawSkill) {
      try {
        const parsed = JSON.parse(rawSkill) as { ids: string[]; from?: FinderBaseLocation };
        const mode: "copy" | "cut" = e.altKey ? "copy" : "cut";
        await transferSkills(parsed.ids, target, mode, parsed.from);
      } catch {}
      return;
    }
    const payloads = await readDropEventPayloads(e.dataTransfer);
    await importPayloads(payloads, target);
  }, [handleMoveBotToDepartment, transferSkills, importPayloads]);

  const handleDropOnCanvas = useCallback(async (e: DragEvent) => {
    if (location.kind === "skill" && activeSkill?.editable) {
      const files = Array.from(e.dataTransfer.files ?? []);
      if (!files.length) return;
      setBusy(true);
      try {
        for (const file of files) {
          const text = await file.text();
          const isScript = /\.(?:mjs|js|cjs|ts|mts|cts|py|sh|bash|zsh|rb|lua|php|pl|ps1)$/i.test(file.name);
          const targetPath = isScript && !file.name.includes("/") ? `scripts/${file.name}` : file.name;
          await writeSkillFileApi(activeSkill.id, targetPath, text);
        }
        await refresh();
        notice(t("skillsFinder.notice.filesAdded", { count: files.length }));
      } catch (cause) {
        setStatusError(cause instanceof Error ? cause.message : t("skills.error.import"));
      } finally {
        setBusy(false);
      }
      return;
    }
    const target: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
    await handleDropOnTarget(target, e);
  }, [location, activeSkill, handleDropOnTarget, refresh, notice]);

  const handlePaste = useCallback(async (targetOverride?: FinderBaseLocation) => {
    const target: FinderBaseLocation = targetOverride ?? (location.kind === "skill" ? location.parent : location);
    if (!isWritableLocation(target)) return;
    if (clipboard && clipboard.ids.length > 0) {
      await transferSkills(clipboard.ids, target, clipboard.mode, clipboard.from);
      return;
    }
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text) return;
      const classified = classifyPastedText(text);
      if (!classified) return;
      setBusy(true);
      const scope = scopeForLocation(target);
      const res = classified.kind === "source"
        ? await importWorkspaceSkillsApi({ source: classified.source, scope })
        : await importWorkspaceSkillsApi({ text: classified.text, scope });
      await refresh();
      if (res.skills.length) {
        setSelectedIds(new Set([res.skills[0]!.id]));
        setInspectorOpen(true);
        notice(res.skills.length === 1
          ? t("skillsFinder.notice.importedOne", { name: res.skills[0]!.name })
          : t("skillsFinder.notice.importedMany", { count: res.skills.length }));
      }
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  }, [location, clipboard, transferSkills, refresh, notice]);

  const handleDuplicate = useCallback(async (skill: WorkspaceSkillItem) => {
    setBusy(true);
    try {
      const targetScope = skill.origin === "workspace" ? skill.scope : scopeForLocation(location);
      const copy = await duplicateSkillItemApi(skill.id, targetScope);
      await refresh();
      setSelectedIds(new Set([copy.id]));
      setInspectorOpen(true);
      notice(t("skillsFinder.notice.duplicated", { name: copy.name }));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setBusy(false);
    }
  }, [location, refresh, notice]);

  const handleRemove = useCallback(async (targets: readonly WorkspaceSkillItem[]) => {
    const removable = targets.filter((s) => !s.readOnly);
    if (!removable.length) return;
    setBusy(true);
    try {
      for (const skill of removable) {
        await deleteSkillItemApi(skill.id);
      }
      if (location.kind === "skill" && removable.some((s) => s.id === location.skillId)) {
        navigate(location.parent);
      }
      setSelectedIds(new Set());
      await refresh();
      notice(removable.length === 1
        ? t("skillsFinder.notice.removedOne", { name: removable[0]!.name })
        : t("skillsFinder.notice.removedMany", { count: removable.length }));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.remove"));
    } finally {
      setBusy(false);
    }
  }, [location, navigate, refresh, notice]);

  const handleRenameCommit = async (skill: WorkspaceSkillItem, nextName: string) => {
    setRenamingId(null);
    if (!nextName || nextName === skill.name) return;
    try {
      const updated = await patchSkillItemApi(skill.id, { rename: nextName });
      await refresh();
      if (updated) setSelectedIds(new Set([updated.id]));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.rename"));
    }
  };

  const handlePromptSubmit = async (value: string) => {
    if (!prompt) return;
    setBusy(true);
    setPromptError("");
    const target: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
    const scope = scopeForLocation(target);
    try {
      if (prompt.kind === "new-skill") {
        const created = await createWorkspaceSkillApi({ name: value, scope });
        setPrompt(null);
        await refresh();
        if (location.kind === "root" || location.kind === "computer" || location.kind === "linked") {
          navigate({ kind: "all-bots" });
        }
        setSelectedIds(new Set([created.id]));
        setSelectedFile("SKILL.md");
        setStartEditingNew(true);
        setInspectorOpen(true);
        notice(t("skillsFinder.notice.created", { name: created.name }));
      } else if (prompt.kind === "paste-link") {
        const classified = classifyPastedText(value);
        const res = classified?.kind === "markdown"
          ? await importWorkspaceSkillsApi({ text: classified.text, scope })
          : await importWorkspaceSkillsApi({ source: value, scope });
        setPrompt(null);
        await refresh();
        if (res.skills.length) {
          setSelectedIds(new Set([res.skills[0]!.id]));
          setInspectorOpen(true);
          notice(res.skills.length === 1
            ? t("skillsFinder.notice.importedOne", { name: res.skills[0]!.name })
            : t("skillsFinder.notice.importedMany", { count: res.skills.length }));
        }
      } else if (prompt.kind === "link-folder") {
        const folder = await addLinkedFolderApi(value, scope);
        setPrompt(null);
        await refresh();
        navigate({ kind: "linked", folderId: folder.id });
        notice(t("skillsFinder.notice.linked", { name: folder.label }));
      }
    } catch (cause) {
      setPromptError(cause instanceof Error ? cause.message : t("skills.error.import"));
    } finally {
      setBusy(false);
    }
  };

  const handleLinkFolder = async () => {
    const picker = window.ogb?.remoteClient?.active ? undefined : window.ogb?.pickFolder;
    if (picker) {
      const picked = await picker();
      if (!picked) return;
      setBusy(true);
      try {
        const target: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
        const folder = await addLinkedFolderApi(picked, scopeForLocation(target));
        await refresh();
        navigate({ kind: "linked", folderId: folder.id });
        notice(t("skillsFinder.notice.linked", { name: folder.label }));
      } catch (cause) {
        setStatusError(cause instanceof Error ? cause.message : t("skills.error.import"));
      } finally {
        setBusy(false);
      }
      return;
    }
    setPromptError("");
    setPrompt({ kind: "link-folder" });
  };

  const handleUnlinkFolder = async (folder: LinkedSkillFolder) => {
    setBusy(true);
    try {
      await removeLinkedFolderApi(folder.id);
      if (location.kind === "linked" && location.folderId === folder.id) navigate({ kind: "all-bots" });
      await refresh();
      notice(t("skillsFinder.notice.unlinked", { name: folder.label }));
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.remove"));
    } finally {
      setBusy(false);
    }
  };

  const nativeSkillFolderPicker = window.ogb?.remoteClient?.active ? undefined : window.ogb?.pickSkillFolder;

  const handleImportFolder = async () => {
    if (!nativeSkillFolderPicker) return;
    const picked = await nativeSkillFolderPicker();
    if (!picked) return;
    if ("error" in picked) {
      setStatusError(t("skills.import.folder.unreadable"));
      return;
    }
    const target: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
    await importPayloads([{ kind: "files", files: picked.files }], target);
  };

  const handleImportPickedFiles = () => {
    filePickerRef.current?.click();
  };

  const handleUndo = useCallback(async () => {
    if (!undoEntry) return;
    const current = undoEntry;
    setUndoEntry(null);
    setBusy(true);
    try {
      await current.undo();
      setStatusNotice("");
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : t("skills.error.update"));
    } finally {
      setBusy(false);
    }
  }, [undoEntry]);

  useFinderKeyboard({
    disabled: Boolean(prompt || renamingId || pluginReview),
    location,
    searchRef,
    selectedIds,
    visibleSkills,
    allSkills: snapshot.skills,
    activeSkill,
    hasUndo: Boolean(undoEntry),
    onNewSkill: () => { setPromptError(""); setPrompt({ kind: "new-skill" }); },
    onUp: goUp,
    onBack: goBack,
    onForward: goForward,
    onSelectIds: (ids) => { setSelectedIds(ids); setSelectedFile("SKILL.md"); },
    onCopy: (ids, from) => { setClipboard({ mode: "copy", ids, from }); notice(t("skillsFinder.notice.clipboardCopy", { count: ids.length })); },
    onCut: (ids, from) => { setClipboard({ mode: "cut", ids, from }); notice(t("skillsFinder.notice.clipboardCut", { count: ids.length })); },
    onPaste: () => { void handlePaste(); },
    onDuplicate: (skill) => { void handleDuplicate(skill); },
    onUndo: () => { void handleUndo(); },
    onToggleInspector: () => setInspectorOpen((v) => !v),
    onRemove: (targets) => { void handleRemove(targets); },
  });

  const cutIds = useMemo(() => new Set(clipboard?.mode === "cut" ? clipboard.ids : []), [clipboard]);
  const revealFn = window.ogb?.remoteClient?.active ? undefined : window.ogb?.revealInFolder;

  const openAddMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setContextMenu({ kind: "empty", x: rect.left - 180, y: rect.bottom + 6 });
  };

  const narrowLocationValue = location.kind === "all-bots" ? "all-bots"
    : location.kind === "root" ? "root"
      : location.kind === "department" ? `dept:${location.department}`
        : location.kind === "bot" ? `bot:${location.botId}`
          : location.kind === "device" ? `device:${location.deviceId}`
              : location.kind === "computer" ? `computer:${location.locationId}`
                : location.kind === "linked" ? `linked:${location.folderId}` : "all-bots";

  const onNarrowLocationChange = (val: string) => {
    if (val === "all-bots") navigate({ kind: "all-bots" });
    else if (val === "root") navigate({ kind: "root" });
    else if (val.startsWith("dept:")) navigate({ kind: "department", department: val.slice(5) });
    else if (val.startsWith("bot:")) navigate({ kind: "bot", botId: val.slice(4) });
    else if (val.startsWith("device:")) navigate({ kind: "device", deviceId: val.slice(7) });
    else if (val.startsWith("computer:")) navigate({ kind: "computer", locationId: val.slice(9) });
    else if (val.startsWith("linked:")) navigate({ kind: "linked", folderId: val.slice(7) });
  };

  const itemCount = location.kind === "skill" && activeSkill
    ? activeSkill.files.length
    : folders.length + visibleSkills.length;

  return (
    <ToolPage label={t("skillsFinder.title")}>
      <div className="@container/finder flex min-h-0 flex-1 flex-col antialiased" style={{ fontFamily: FINDER_FONT }}>
        <FinderToolbar
          canBack={historyIndex > 0}
          canForward={historyIndex < history.length - 1}
          canUp={Boolean(parentLocation(location, visibleBots))}
          breadcrumbs={breadcrumbs}
          departments={departments}
          bots={visibleBots}
          narrowLocationValue={narrowLocationValue}
          query={query}
          searchRef={searchRef}
          viewMode={viewMode}
          inspectorOpen={inspectorOpen}
          loading={loading || busy}
          onBackToChat={() => dispatch({ type: "showChat" })}
          onGoBack={goBack}
          onGoForward={goForward}
          onGoUp={goUp}
          onNarrowLocationChange={onNarrowLocationChange}
          onQueryChange={setQuery}
          onViewChange={setView}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
          onRefresh={() => void refresh()}
          onOpenAddMenu={openAddMenu}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <FinderSidebar
            location={location}
            snapshot={snapshot}
            departments={departments}
            bots={visibleBots}
            onNavigate={navigate}
            onDropOnLocation={(target, e) => void handleDropOnTarget(target, e)}
            onDropBotOnDepartment={handleMoveBotToDepartment}
            onLinkFolder={() => void handleLinkFolder()}
            onUnlinkFolder={(folder) => void handleUnlinkFolder(folder)}
          />

          <FinderCanvas
            emptyState={loading ? "loading" : query.trim() ? "filtered" : "folder"}
            location={location}
            viewMode={viewMode}
            sortKey={sortKey}
            sortDir={sortDir}
            folders={folders}
            skills={visibleSkills}
            skillFiles={activeSkill?.files ?? []}
            activeSkill={activeSkill}
            selectedIds={selectedIds}
            selectedFile={selectedFile}
            cutIds={cutIds}
            renamingId={renamingId}
            bots={visibleBots}
            scopeLabel={formatScope}
            isEnabledHere={isEnabledHere}
            onSort={handleSort}
            onSelect={handleSelect}
            onSelectFile={(path) => { setSelectedFile(path); setInspectorOpen(true); }}
            onSelectSkillFile={(skill, path) => {
              setSelectedIds(new Set([skill.id]));
              setSelectedFile(path);
              setInspectorOpen(true);
            }}
            onClearSelection={() => setSelectedIds(new Set())}
            onOpenFolder={navigate}
            onOpenSkill={openSkill}
            onToggleSkill={(skill) => void toggleSkill(skill)}
            onCommitRename={(skill, nextName) => void handleRenameCommit(skill, nextName)}
            onCancelRename={() => setRenamingId(null)}
            onContextMenuSkill={(skill, e) => {
              if (!selectedIds.has(skill.id)) setSelectedIds(new Set([skill.id]));
              setContextMenu({ kind: "skill", skill, x: e.clientX, y: e.clientY });
            }}
            onContextMenuFolder={(folder, e) => setContextMenu({ kind: "folder", folder, x: e.clientX, y: e.clientY })}
            onContextMenuEmpty={(e) => { e.preventDefault(); setContextMenu({ kind: "empty", x: e.clientX, y: e.clientY }); }}
            onDropOnFolder={(target, e) => void handleDropOnTarget(target, e)}
            onDropOnCanvas={(e) => void handleDropOnCanvas(e)}
          />

          {inspectorOpen && activeSkill && (
            <FinderInspector
              skill={activeSkill}
              locationLabel={formatScope(activeSkill)}
              selectedFile={selectedFile}
              botContextId={botContextId}
              bots={bots}
              departments={departments}
              devices={snapshot.devices ?? []}
              pluginSkills={snapshot.skills.filter((s) => s.plugin && s.plugin.name === activeSkill.plugin?.name)}
              busy={busy}
              startEditing={startEditingNew}
              onClearStartEditing={() => setStartEditingNew(false)}
              onSelectFile={setSelectedFile}
              onToggleEnabled={(skill) => void toggleSkill(skill)}
              onUpdateScope={(skill, nextScope) => void handleUpdateScope(skill, nextScope)}
              onSaveError={setStatusError}
              onSaveFile={async (skill, path, content) => {
                await writeSkillFileApi(skill.id, path, content);
                await refresh();
                notice(t("skillsFinder.notice.saved", { file: path }));
              }}
              onCreateFile={async (skill, path) => {
                await writeSkillFileApi(skill.id, path, "");
                await refresh();
                setSelectedFile(path);
                setStartEditingNew(true);
              }}
              onDeleteFile={async (skill, path) => {
                await deleteSkillFileApi(skill.id, path);
                await refresh();
                if (selectedFile === path) setSelectedFile("SKILL.md");
              }}
              onDuplicate={(skill) => void handleDuplicate(skill)}
              onCopyToWorkspace={(skill) => void transferSkills([skill.id], { kind: "all-bots" }, "copy")}
              onRemove={(skill) => void handleRemove([skill])}
              onTogglePlugin={(name, enabled) => void handleTogglePlugin(name, enabled)}
              onRemovePlugin={(name) => void handleRemovePlugin(name)}
              onReveal={revealFn ? (diskPath) => { void revealFn(diskPath); } : undefined}
              onClose={() => setInspectorOpen(false)}
            />
          )}
        </div>

        <FinderPathBar
          breadcrumbs={breadcrumbs}
          itemCount={itemCount}
          selectedCount={selectedIds.size}
          statusError={statusError}
          statusNotice={statusNotice}
          canUndo={Boolean(undoEntry)}
          onNavigate={navigate}
          onDropOnCrumb={(target, e) => void handleDropOnTarget(target, e)}
          onUndo={() => void handleUndo()}
        />
      </div>

      <input
        ref={filePickerRef}
        type="file"
        multiple
        accept=".md,.markdown,.mjs,.js,.cjs,.ts,.mts,.cts,.py,.sh,.bash,.zsh,.rb,.lua,.txt,.json,.yaml,.yml,.zip,.skill"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={async (e) => {
          const payloads = await readFileListPayloads(e.target.files);
          e.target.value = "";
          const target: FinderBaseLocation = location.kind === "skill" ? location.parent : location;
          await importPayloads(payloads, target);
        }}
      />

      {contextMenu && (
        <FinderContextMenu
          menu={contextMenu}
          canPaste={Boolean(clipboard?.ids.length) && isWritableLocation(location)}
          canLinkLocal={snapshot.localAvailable}
          canReveal={Boolean(revealFn)}
          onClose={() => setContextMenu(null)}
          onNewSkill={() => { setPromptError(""); setPrompt({ kind: "new-skill" }); }}
          onPasteLink={() => { setPromptError(""); setPrompt({ kind: "paste-link" }); }}
          onImportFolder={nativeSkillFolderPicker ? () => void handleImportFolder() : undefined}
          onImportFiles={handleImportPickedFiles}
          onLinkFolder={() => void handleLinkFolder()}
          onOpenSkill={openSkill}
          onCopySkill={(skill) => {
            const ids = selectedIds.has(skill.id) ? [...selectedIds] : [skill.id];
            setClipboard({ mode: "copy", ids, from: location.kind === "skill" ? location.parent : location });
            notice(t("skillsFinder.notice.clipboardCopy", { count: ids.length }));
          }}
          onCutSkill={(skill) => {
            const ids = (selectedIds.has(skill.id) ? [...selectedIds] : [skill.id]).filter((id) => !snapshot.skills.find((s) => s.id === id)?.readOnly);
            if (!ids.length) return;
            setClipboard({ mode: "cut", ids, from: location.kind === "skill" ? location.parent : location });
            notice(t("skillsFinder.notice.clipboardCut", { count: ids.length }));
          }}
          onPasteHere={(folder) => void handlePaste(folder?.location)}
          onDuplicateSkill={(skill) => void handleDuplicate(skill)}
          onRenameSkill={(skill) => setRenamingId(skill.id)}
          onRevealSkill={(skill) => { if (skill.diskPath && revealFn) void revealFn(skill.diskPath); }}
          onRemoveSkill={(skill) => {
            const targets = selectedIds.has(skill.id)
              ? snapshot.skills.filter((s) => selectedIds.has(s.id))
              : [skill];
            void handleRemove(targets);
          }}
          onOpenFolder={(folder) => navigate(folder.location)}
        />
      )}

      {prompt && (
        <Layer modal>
          <FinderQuickPrompt
            prompt={prompt}
            busy={busy}
            error={promptError}
            onClose={() => setPrompt(null)}
            onSubmit={(val) => void handlePromptSubmit(val)}
          />
        </Layer>
      )}

      {pluginReview && (
        <Layer modal>
          <PluginReviewDialog
            key={pluginReview.review.digest}
            plugin={pluginReview.review}
            busy={busy}
            error={promptError}
            onClose={closePluginReview}
            onAdd={() => void addReviewedPlugin()}
          />
        </Layer>
      )}
    </ToolPage>
  );
}
