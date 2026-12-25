import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowDownAZ, ArrowUp, Check, Folder, Loader2, Monitor, Pencil, Trash2, X } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { deleteEmptyDepartments, type SkippedDepartmentReason } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { imeComposing } from "@/lib/send-key";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { renameDepartment, saveDepartmentOrder } from "./bot-sections";

const PREVIEW_LIMIT = 12;

interface DepartmentRowInfo {
  name: string;
  activeBots: number;
  archivedBots: number;
  movedBots: number;
  rooms: number;
  hasComputer: boolean;
  empty: boolean;
}

const sameOrder = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((name, index) => name === right[index]);

const sortNamesAZ = (names: readonly string[]) =>
  [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

function skippedLabel(entry: { reason: SkippedDepartmentReason; error?: string }): string {
  if (entry.reason === "has-computer") return t("team.manage.computerAssigned");
  if (entry.reason === "has-archived-bots") return t("team.manage.skipHasArchivedBots");
  if (entry.reason === "has-rooms") return t("team.manage.skipHasRooms");
  if (entry.reason === "has-bots") return t("team.manage.skipHasBots");
  return entry.error || t("team.manage.inUse");
}

export function ManageDepartmentsDialog({ onClose, onRenamed, extraBotsBySection }: {
  onClose: () => void;
  onRenamed?: (from: string, to: string) => void;
  /** Other-place bots arranged into this server's departments under One List (kept outside this server's store). */
  extraBotsBySection?: ReadonlyMap<string, number>;
}) {
  const dispatch = useStoreDispatch();
  const state = useStoreSelector((s) => ({ sections: s.sections, bots: s.bots, groups: s.groups }), sameFields);
  const ownerOrAdmin = useOwnerOrAdmin();
  const isAdmin = ownerOrAdmin !== false;
  const dialog = useRef<HTMLDivElement>(null);
  const id = useId();
  const mountedRef = useRef(true);

  const [computerSections, setComputerSections] = useState<Set<string>>(() => new Set());
  const [computersState, setComputersState] = useState<"loading" | "ready" | "error">(() => (ownerOrAdmin === false ? "ready" : "loading"));
  const [computersNonce, setComputersNonce] = useState(0);
  const [editing, setEditing] = useState<{ from: string; draft: string } | null>(null);
  const [confirmingTargets, setConfirmingTargets] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<"order" | "rename" | "prune" | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const editingRef = useRef(editing);
  editingRef.current = editing;
  const confirmingRef = useRef(confirmingTargets);
  confirmingRef.current = confirmingTargets;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const focusInside = useCallback((selector?: string) => {
    const apply = () => {
      const root = dialog.current;
      if (!root) return;
      const target = selector ? root.querySelector<HTMLElement>(selector) : null;
      (target && !target.hasAttribute("disabled") ? target : root).focus();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
    else apply();
  }, []);

  const cancelEditing = useCallback((returnTo?: string) => {
    setEditing(null);
    setError("");
    focusInside(returnTo ? `[data-manage-department-rename="${CSS.escape(returnTo)}"]` : undefined);
  }, [focusInside]);

  const closePrunePreview = useCallback(() => {
    setConfirmingTargets(null);
    focusInside("[data-manage-departments-prune]");
  }, [focusInside]);

  useModalDialog(dialog, () => {
    if (busyRef.current) return;
    if (editingRef.current) { cancelEditing(editingRef.current.from); return; }
    if (confirmingRef.current) { closePrunePreview(); return; }
    onClose();
  });

  useEffect(() => {
    if (ownerOrAdmin === false) {
      setComputersState("ready");
      return;
    }
    if (ownerOrAdmin !== true) {
      setComputersState("loading");
      return;
    }
    let alive = true;
    setComputersState("loading");
    void api<{ computers?: Array<{ section?: string | null }> }>("/api/team-computers", { timeoutMs: 10_000 })
      .then((res) => {
        if (!alive) return;
        if (!Array.isArray(res?.computers)) {
          setComputersState("error");
          return;
        }
        const assigned = new Set<string>();
        for (const computer of res.computers) {
          const section = computer?.section?.trim();
          if (section) assigned.add(section);
        }
        setComputerSections(assigned);
        setComputersState("ready");
      })
      .catch(() => {
        if (alive) setComputersState("error");
      });
    return () => { alive = false; };
  }, [ownerOrAdmin, computersNonce]);

  const departments = state.sections ?? [];
  const rows = useMemo<DepartmentRowInfo[]>(() => departments.map((name) => {
    let activeBots = extraBotsBySection?.get(name) ?? 0;
    let archivedBots = 0;
    let movedBots = 0;
    for (const bot of state.bots) {
      if (isPlaceId(bot.id) || (bot.section?.trim() ?? "") !== name) continue;
      if (bot.hidden) {
        if (bot.movedTo) movedBots += 1;
        else archivedBots += 1;
      } else {
        activeBots += 1;
      }
    }
    const rooms = state.groups.filter((group) => (group.section?.trim() ?? "") === name).length;
    const hasComputer = computerSections.has(name);
    return {
      name,
      activeBots,
      archivedBots,
      movedBots,
      rooms,
      hasComputer,
      empty: activeBots === 0 && archivedBots === 0 && movedBots === 0 && rooms === 0 && !hasComputer,
    };
  }), [departments, state.bots, state.groups, computerSections, extraBotsBySection]);

  const emptyDepartments = useMemo(() => rows.filter((row) => row.empty).map((row) => row.name), [rows]);
  const sortedNames = useMemo(() => sortNamesAZ(departments), [departments]);
  const alreadySorted = departments.length < 2 || sameOrder(departments, sortedNames);

  useEffect(() => {
    if (editing && !departments.includes(editing.from)) {
      setEditing(null);
      setError("");
      focusInside();
    }
  }, [departments, editing, focusInside]);

  useEffect(() => {
    if (!confirmingTargets) return;
    if (computersState !== "ready") {
      setConfirmingTargets(null);
      focusInside();
      return;
    }
    const liveEmpty = new Set(emptyDepartments);
    const remaining = confirmingTargets.filter((name) => liveEmpty.has(name));
    if (remaining.length === 0) {
      setConfirmingTargets(null);
      focusInside();
    } else if (remaining.length !== confirmingTargets.length) {
      setConfirmingTargets(remaining);
    }
  }, [confirmingTargets, computersState, emptyDepartments, focusInside]);

  const subtitle = (() => {
    if (departments.length === 0) return t("team.manage.emptyList");
    if (emptyDepartments.length === 0) {
      return departments.length === 1
        ? t("team.manage.subtitleOne")
        : t("team.manage.subtitle", { count: departments.length });
    }
    if (departments.length === 1 && emptyDepartments.length === 1) return t("team.manage.subtitleOneEmpty");
    return t("team.manage.subtitleWithEmpty", { count: departments.length, empty: emptyDepartments.length });
  })();

  const applyOrder = async (nextOrder: string[], successMessage?: string) => {
    if (!isAdmin || busyRef.current || sameOrder(departments, nextOrder)) return;
    busyRef.current = "order";
    setBusy("order");
    setError("");
    setStatus("");
    try {
      const ok = await saveDepartmentOrder(dispatch, departments, nextOrder);
      if (!ok) setError(t("team.manage.reorderFailed"));
      else if (successMessage) setStatus(successMessage);
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  };

  const moveRow = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= departments.length) return;
    const next = [...departments];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    void applyOrder(next);
  };

  const commitRename = async () => {
    const current = editingRef.current;
    if (!current || !isAdmin || busyRef.current) return;
    const next = current.draft.trim();
    if (next === current.from) {
      cancelEditing(current.from);
      return;
    }
    if (!next || next.length > 60) {
      setError(t("team.manage.nameLength"));
      return;
    }
    if (departments.includes(next)) {
      setError(t("team.manage.duplicateName"));
      return;
    }
    busyRef.current = "rename";
    setBusy("rename");
    setError("");
    setStatus("");
    try {
      await renameDepartment(dispatch, current.from, next);
      setComputerSections((prev) => {
        if (!prev.has(current.from)) return prev;
        const updated = new Set(prev);
        updated.delete(current.from);
        updated.add(next);
        return updated;
      });
      onRenamed?.(current.from, next);
      setEditing(null);
      focusInside(`[data-manage-department-rename="${CSS.escape(next)}"]`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  };

  const runPruneEmpty = async () => {
    const targets = confirmingRef.current;
    if (!isAdmin || busyRef.current || computersState !== "ready" || !targets?.length) return;
    busyRef.current = "prune";
    setBusy("prune");
    setError("");
    setStatus("");
    try {
      const result = await deleteEmptyDepartments(targets);
      dispatch({ type: "sections", sections: result.sections });
      if (!mountedRef.current) return;
      const computerSkips = result.skipped.filter((entry) => entry.reason === "has-computer").map((entry) => entry.section);
      if (computerSkips.length > 0) {
        setComputerSections((prev) => new Set([...prev, ...computerSkips]));
      }
      setConfirmingTargets(null);
      focusInside("[data-manage-departments-prune]");
      const removedCount = result.removed.length;
      const base = removedCount === 0
        ? t("team.manage.removedNone")
        : removedCount === 1
          ? t("team.manage.removedOne")
          : t("team.manage.removedMany", { count: removedCount });
      const unexpectedSkips = result.skipped.filter((entry) => targets.includes(entry.section));
      if (unexpectedSkips.length > 0) {
        const detail = unexpectedSkips.map((entry) => `${entry.section} (${skippedLabel(entry)})`).join(", ");
        setStatus(`${base} ${t("team.manage.skippedNote", { count: unexpectedSkips.length })} ${detail}`);
      } else {
        setStatus(base);
      }
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause));
      const refreshed = await api<{ sections?: unknown }>("/api/sidebar-sections", { timeoutMs: 10_000 })
        .then((res) => (Array.isArray(res?.sections) ? res.sections.filter((name): name is string => typeof name === "string") : null))
        .catch(() => null);
      if (refreshed) dispatch({ type: "sections", sections: refreshed });
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const formatMeta = (row: DepartmentRowInfo): string => {
    const parts: string[] = [
      row.activeBots === 0
        ? t("team.manage.botCountZero")
        : row.activeBots === 1
          ? t("team.manage.botCountOne")
          : t("team.manage.botCountMany", { count: row.activeBots }),
    ];
    if (row.archivedBots > 0) parts.push(t("team.manage.archivedCount", { count: row.archivedBots }));
    if (row.movedBots > 0) parts.push(t("team.manage.movedCount", { count: row.movedBots }));
    if (row.rooms === 1) parts.push(t("team.manage.roomCountOne"));
    else if (row.rooms > 1) parts.push(t("team.manage.roomCountMany", { count: row.rooms }));
    if (row.hasComputer) parts.push(t("team.manage.computerAssigned"));
    return parts.join(" · ");
  };

  return createPortal(
    <div
      className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-busy={busy !== null}
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        data-manage-departments-dialog
        className="ui-modal flex max-h-[min(42rem,calc(100dvh-2rem))] w-full max-w-[560px] flex-col text-ink outline-none"
      >
        <div className="flex items-start gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0 flex-1">
            <h2 id={`${id}-title`} className="truncate text-[18px] font-semibold leading-6 tracking-[-0.01em]">
              {t("team.manage.title")}
            </h2>
            <p data-manage-departments-subtitle className="mt-0.5 text-[12px] leading-4 tabular-nums text-ink-secondary">
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            data-manage-departments-close
            aria-label={t("team.closeDialog")}
            title={t("common.close")}
            disabled={busy !== null}
            onClick={onClose}
            className="ui-icon-button -me-1.5 -mt-1 hover:bg-ink/[0.06] disabled:opacity-40"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {departments.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline/40 px-5 pb-3">
            <button
              type="button"
              data-manage-departments-sort
              disabled={!isAdmin || busy !== null || alreadySorted}
              onClick={() => void applyOrder(sortedNames, t("team.manage.sorted"))}
              className="ui-button ui-button-sm inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] disabled:opacity-40"
            >
              {busy === "order" ? <Loader2 size={13} className="animate-spin" /> : <ArrowDownAZ size={14} aria-hidden="true" />}
              <span>{t("team.manage.sortAZ")}</span>
            </button>

            {emptyDepartments.length > 0 ? (
              <button
                type="button"
                data-manage-departments-prune
                aria-expanded={confirmingTargets !== null}
                disabled={!isAdmin || busy !== null || computersState !== "ready"}
                onClick={() => {
                  setConfirmingTargets((current) => (current ? null : [...emptyDepartments]));
                  setError("");
                }}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-danger/35 bg-danger/10 px-3 py-1 text-[12px] font-medium text-danger transition-colors hover:bg-danger/15 disabled:opacity-40"
              >
                {computersState === "loading" ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
                <span>
                  {emptyDepartments.length === 1
                    ? t("team.manage.removeEmptyOne")
                    : t("team.manage.removeEmptyMany", { count: emptyDepartments.length })}
                </span>
              </button>
            ) : (
              <span data-manage-departments-no-empty className="text-[12px] text-ink-secondary">
                {t("team.manage.noEmpty")}
              </span>
            )}
          </div>
        )}

        {computersState === "error" && (
          <div
            role="alert"
            data-manage-departments-computers-error
            className="mx-5 mt-3 flex shrink-0 items-center justify-between gap-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger"
          >
            <span>{t("team.manage.computersLoadFailed")}</span>
            <button
              type="button"
              data-manage-departments-computers-retry
              disabled={busy !== null}
              onClick={() => setComputersNonce((count) => count + 1)}
              className="shrink-0 rounded-md border border-danger/40 px-2.5 py-1 text-[12px] font-medium text-danger hover:bg-danger/15 disabled:opacity-40"
            >
              {t("common.tryAgain")}
            </button>
          </div>
        )}

        {confirmingTargets && confirmingTargets.length > 0 && (
          <div
            role="region"
            aria-label={confirmingTargets.length === 1 ? t("team.manage.confirmTitleOne") : t("team.manage.confirmTitleMany", { count: confirmingTargets.length })}
            data-manage-departments-prune-preview
            className="mx-5 mt-3 max-h-[45vh] shrink-0 overflow-y-auto rounded-xl border border-danger/35 bg-inset p-3.5"
          >
            <p className="text-[13px] font-semibold text-ink">
              {confirmingTargets.length === 1
                ? t("team.manage.confirmTitleOne")
                : t("team.manage.confirmTitleMany", { count: confirmingTargets.length })}
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
              {t("team.manage.confirmBody")}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {confirmingTargets.slice(0, PREVIEW_LIMIT).map((name) => (
                <span key={name} className="max-w-full truncate rounded-md border border-hairline/60 bg-panel px-2 py-0.5 text-[12px] text-ink">
                  {name}
                </span>
              ))}
              {confirmingTargets.length > PREVIEW_LIMIT && (
                <span className="rounded-md bg-raised px-2 py-0.5 text-[12px] text-ink-secondary">
                  {t("team.manage.moreCount", { count: confirmingTargets.length - PREVIEW_LIMIT })}
                </span>
              )}
            </div>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                data-manage-departments-prune-cancel
                disabled={busy !== null}
                onClick={closePrunePreview}
                className="ui-button ui-button-sm min-h-8 rounded-full px-3.5 py-1 text-[12px]"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-manage-departments-prune-confirm
                disabled={!isAdmin || busy !== null || computersState !== "ready"}
                onClick={() => void runPruneEmpty()}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-danger px-3.5 py-1 text-[12px] font-medium text-danger-ink hover:brightness-110 disabled:opacity-40"
              >
                {busy === "prune" && <Loader2 size={13} className="animate-spin" />}
                <span>
                  {busy === "prune"
                    ? t("team.manage.removing")
                    : confirmingTargets.length === 1
                      ? t("team.manage.confirmActionOne")
                      : t("team.manage.confirmActionMany", { count: confirmingTargets.length })}
                </span>
              </button>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" data-manage-departments-error className="mx-5 mt-3 shrink-0 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {error}
          </p>
        )}

        {status && (
          <p role="status" data-manage-departments-status className="mx-5 mt-3 shrink-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[12px] text-ink-secondary">
            {status}
          </p>
        )}

        <ul
          data-manage-departments-list
          aria-label={t("team.manage.title")}
          className="mt-2 min-h-0 flex-1 overflow-y-auto px-3 pb-4"
        >
          {rows.length === 0 && (
            <li className="px-3 py-8 text-center text-[13px] text-ink-secondary">
              {t("team.manage.emptyList")}
            </li>
          )}
          {rows.map((row, index) => {
            const isEditing = editing?.from === row.name;
            return (
              <li
                key={row.name}
                data-manage-department-row={row.name}
                data-manage-department-empty={row.empty ? "true" : "false"}
                className="flex min-h-12 items-center gap-2.5 rounded-xl px-2.5 py-2 hover:bg-raised/40"
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-inset text-ink-secondary">
                  {row.hasComputer ? <Monitor size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
                </span>

                <div className="min-w-0 flex-1">
                  {isEditing ? (
                    <div className="flex items-center gap-1">
                      <input
                        autoFocus
                        dir="auto"
                        maxLength={60}
                        value={editing.draft}
                        disabled={busy !== null}
                        data-manage-department-rename-input
                        aria-label={t("team.renameAria", { name: row.name })}
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => { setEditing({ from: row.name, draft: event.target.value }); if (error) setError(""); }}
                        onKeyDown={(event) => {
                          if (imeComposing(event.nativeEvent)) return;
                          if (event.key === "Enter") { event.preventDefault(); void commitRename(); }
                          else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelEditing(row.name); }
                        }}
                        className="h-8 min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-2.5 text-[13px] text-ink outline-none focus:border-focus"
                      />
                      <button
                        type="button"
                        data-manage-department-rename-save
                        disabled={busy !== null}
                        aria-label={t("team.manage.saveRenameAria", { name: row.name })}
                        title={t("common.save")}
                        onClick={() => void commitRename()}
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
                      >
                        {busy === "rename" ? <Loader2 size={14} className="animate-spin" /> : <Check size={15} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        data-manage-department-rename-cancel
                        disabled={busy !== null}
                        aria-label={t("team.manage.cancelRenameAria", { name: row.name })}
                        title={t("common.cancel")}
                        onClick={() => cancelEditing(row.name)}
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
                      >
                        <X size={15} aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-ink" title={row.name}>
                          {row.name}
                        </span>
                        {row.empty && (
                          <span className="shrink-0 rounded-full border border-hairline/70 bg-inset px-2 py-0.5 text-[11px] font-medium leading-3 text-ink-secondary">
                            {t("team.manage.emptyBadge")}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[12px] leading-4 tabular-nums text-ink-secondary">
                        {formatMeta(row)}
                      </p>
                    </>
                  )}
                </div>

                {!isEditing && isAdmin && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      data-manage-department-up={row.name}
                      disabled={busy !== null || index === 0}
                      aria-label={t("team.manage.moveUpAria", { name: row.name })}
                      title={t("team.moveUp")}
                      onClick={() => moveRow(index, -1)}
                      className="flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
                    >
                      <ArrowUp size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-manage-department-down={row.name}
                      disabled={busy !== null || index === rows.length - 1}
                      aria-label={t("team.manage.moveDownAria", { name: row.name })}
                      title={t("team.moveDown")}
                      onClick={() => moveRow(index, 1)}
                      className="flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
                    >
                      <ArrowDown size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-manage-department-rename={row.name}
                      disabled={busy !== null}
                      aria-label={t("team.renameAria", { name: row.name })}
                      title={t("team.rename")}
                      onClick={() => { setEditing({ from: row.name, draft: row.name }); setError(""); }}
                      className="flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
