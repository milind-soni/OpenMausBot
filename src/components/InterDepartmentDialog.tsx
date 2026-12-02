import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, Check, Loader2, MessageSquarePlus, Network, Users, X } from "lucide-react";

import { normalizeDepartmentLinks, type DepartmentCoordinationMode } from "../../shared/departments";
import { cn } from "@/lib/cn";
import { createCrossDepartmentRoom, ensureDefaultGroup, saveDepartmentCoordination } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

export function InterDepartmentDialog({ onClose }: { onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const state = useStoreSelector((s) => ({ departmentMeta: s.departmentMeta, sections: s.sections, bots: s.bots }), sameFields);
  const isAdmin = useOwnerOrAdmin() !== false;
  const current = state.departmentMeta.coordination;

  const departments = useMemo(() => {
    const names = new Set<string>([
      ...(state.sections ?? []),
      ...state.bots.filter((b) => !b.hidden && !b.defaultBot && b.section?.trim()).map((b) => b.section!.trim()),
    ]);
    return [...names];
  }, [state.sections, state.bots]);

  const [enabled, setEnabled] = useState(current.enabled);
  const [mode, setMode] = useState<DepartmentCoordinationMode>(current.mode);
  const [customLinks, setCustomLinks] = useState((current.links ?? []).length > 0);
  const [links, setLinks] = useState<Array<[string, string]>>(current.links ?? []);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);

  const [syncSections, setSyncSections] = useState<string[]>(() => departments.slice(0, 2));
  const [syncName, setSyncName] = useState("");
  const [creatingSync, setCreatingSync] = useState(false);
  const [openingHub, setOpeningHub] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.querySelector<HTMLElement>("[role=switch], input")?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);

  const allPairs = useMemo(() => {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < departments.length; i += 1) {
      for (let j = i + 1; j < departments.length; j += 1) {
        pairs.push([departments[i], departments[j]]);
      }
    }
    return pairs;
  }, [departments]);

  const pairSelected = (a: string, b: string) =>
    links.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

  const togglePair = (a: string, b: string) => {
    setPolicySaved(false);
    setLinks((prev) => {
      if (prev.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) {
        return prev.filter(([x, y]) => !((x === a && y === b) || (x === b && y === a)));
      }
      return normalizeDepartmentLinks([...prev, [a, b]]);
    });
  };

  const toggleSyncDepartment = (name: string) => {
    setSyncSections((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
  };

  const savePolicy = async () => {
    if (savingPolicy || !isAdmin) return;
    setSavingPolicy(true);
    setError("");
    setPolicySaved(false);
    try {
      const result = await saveDepartmentCoordination({
        enabled,
        mode,
        links: customLinks ? normalizeDepartmentLinks(links) : [],
      });
      dispatch({ type: "departmentMeta", departmentMeta: result.departmentMeta });
      setPolicySaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingPolicy(false);
    }
  };

  const openTeamHub = async () => {
    if (openingHub) return;
    setOpeningHub(true);
    setError("");
    try {
      const { group } = await ensureDefaultGroup({ kind: "team" });
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setOpeningHub(false);
    }
  };

  const launchSyncGroup = async () => {
    if (creatingSync || syncSections.length < 2) return;
    setCreatingSync(true);
    setError("");
    try {
      const { group } = await createCrossDepartmentRoom({
        sections: syncSections,
        name: syncName.trim() || undefined,
      });
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCreatingSync(false);
    }
  };

  const botCountFor = (section: string) =>
    state.bots.filter((b) => !b.hidden && !b.defaultBot && (b.section?.trim() ?? "") === section).length;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !savingPolicy && !creatingSync) onClose(); }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="inter-dept-title"
        className="max-h-[90vh] w-full max-w-[540px] overflow-y-auto rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl"
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
          if (event.key === "Escape" && !savingPolicy && !creatingSync) { event.stopPropagation(); onClose(); }
        }}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Network size={18} className="text-accent" />
            <h2 id="inter-dept-title" className="text-[17px] font-semibold">{t("team.coordination.title")}</h2>
          </div>
          <button aria-label={t("team.closeDialog")} onClick={onClose} className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised">
            <X size={18} />
          </button>
        </div>

        <p className="mb-4 text-[13px] leading-relaxed text-ink-secondary">{t("team.coordination.intro")}</p>

        {/* Policy section */}
        <section className="mb-4 rounded-xl border border-hairline/50 bg-inset/50 p-3.5">
          <label className="flex cursor-pointer items-start justify-between gap-3">
            <div>
              <div className="text-[13px] font-semibold text-ink">{t("team.coordination.enable")}</div>
              <div className="mt-0.5 text-[12px] text-ink-secondary">{t("team.coordination.enableHint")}</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              disabled={!isAdmin || savingPolicy}
              onClick={() => { setEnabled((v) => !v); setPolicySaved(false); }}
              className={cn(
                "relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50",
                enabled ? "bg-accent" : "bg-control",
              )}
            >
              <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-[left]", enabled ? "left-4.5" : "left-0.5")} />
            </button>
          </label>

          {enabled && (
            <div className="mt-3.5 space-y-3 border-t border-hairline/40 pt-3">
              <div>
                <div className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t("team.coordination.modeLabel")}</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(["all", "chiefs"] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      disabled={!isAdmin || savingPolicy}
                      onClick={() => { setMode(option); setPolicySaved(false); }}
                      className={cn(
                        "rounded-xl border p-2.5 text-left transition-colors disabled:opacity-50",
                        mode === option ? "border-accent bg-accent/10" : "border-hairline/50 bg-panel hover:bg-raised/60",
                      )}
                    >
                      <div className="text-[12px] font-semibold text-ink">
                        {t(option === "all" ? "team.coordination.modeAll" : "team.coordination.modeChiefs")}
                      </div>
                      <div className="mt-0.5 text-[11px] text-ink-secondary">
                        {t(option === "all" ? "team.coordination.modeAllHint" : "team.coordination.modeChiefsHint")}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {allPairs.length > 0 && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-ink-secondary">
                    <span>{t("team.coordination.linksLabel")}</span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={!isAdmin || savingPolicy}
                        onClick={() => { setCustomLinks(false); setPolicySaved(false); }}
                        className={cn("rounded-md px-2 py-0.5 text-[11px]", !customLinks ? "bg-accent/15 font-medium text-accent" : "text-ink-tertiary hover:text-ink")}
                      >
                        All
                      </button>
                      <button
                        type="button"
                        disabled={!isAdmin || savingPolicy}
                        onClick={() => { setCustomLinks(true); setPolicySaved(false); }}
                        className={cn("rounded-md px-2 py-0.5 text-[11px]", customLinks ? "bg-accent/15 font-medium text-accent" : "text-ink-tertiary hover:text-ink")}
                      >
                        Custom
                      </button>
                    </div>
                  </div>
                  {!customLinks ? (
                    <div className="rounded-lg bg-panel/70 px-3 py-2 text-[12px] text-ink-secondary">
                      {t("team.coordination.linksAll")}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {allPairs.map(([a, b]) => {
                        const active = pairSelected(a, b);
                        return (
                          <button
                            key={`${a}:${b}`}
                            type="button"
                            disabled={!isAdmin || savingPolicy}
                            onClick={() => togglePair(a, b)}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition-colors",
                              active ? "border-accent bg-accent/15 font-medium text-accent" : "border-hairline/50 bg-panel text-ink-secondary hover:text-ink",
                            )}
                          >
                            {active && <Check size={11} />}
                            <span>{a}</span>
                            <ArrowLeftRight size={11} />
                            <span>{b}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {isAdmin && (
            <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-hairline/40 pt-3">
              <span className="text-[12px] text-success">{policySaved ? t("team.coordination.saved") : ""}</span>
              <button
                type="button"
                disabled={savingPolicy}
                onClick={() => void savePolicy()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-40"
              >
                {savingPolicy && <Loader2 size={13} className="animate-spin" />}
                {t("common.save")}
              </button>
            </div>
          )}
        </section>

        {/* Cross-department sync room creator */}
        <section className="rounded-xl border border-hairline/50 bg-inset/50 p-3.5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <MessageSquarePlus size={15} className="text-accent" />
              {t("team.coordination.syncTitle")}
            </div>
            <button
              type="button"
              disabled={openingHub}
              onClick={() => void openTeamHub()}
              className="inline-flex items-center gap-1 rounded-lg border border-hairline/50 bg-panel px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-40"
            >
              {openingHub ? <Loader2 size={12} className="animate-spin" /> : <Users size={12} />}
              {t("team.coordination.openTeamHub")}
            </button>
          </div>
          <p className="mb-2.5 text-[12px] text-ink-secondary">{t("team.coordination.syncIntro")}</p>

          {departments.length < 2 ? (
            <div className="rounded-lg border border-dashed border-hairline/50 px-3 py-3 text-[12px] text-ink-tertiary">
              {t("team.coordination.needTwoDepartments")}
            </div>
          ) : (
            <>
              <div className="mb-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {departments.map((dept) => {
                  const picked = syncSections.includes(dept);
                  const bots = botCountFor(dept);
                  const peopleCount = (state.departmentMeta.members[dept] ?? []).length;
                  return (
                    <button
                      key={dept}
                      type="button"
                      disabled={creatingSync}
                      onClick={() => toggleSyncDepartment(dept)}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors",
                        picked ? "border-accent bg-accent/10 text-ink" : "border-hairline/50 bg-panel text-ink-secondary hover:bg-raised/60 hover:text-ink",
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium text-ink">{dept}</div>
                        <div className="text-[11px] text-ink-tertiary">
                          {bots} {bots === 1 ? "bot" : "bots"}
                          {peopleCount > 0 ? ` · ${peopleCount === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: peopleCount })}` : ""}
                        </div>
                      </div>
                      <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", picked ? "border-accent bg-accent text-white" : "border-hairline")}>
                        {picked && <Check size={11} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={syncName}
                  maxLength={100}
                  disabled={creatingSync}
                  placeholder={syncSections.length >= 2 ? syncSections.join(" ↔ ") : t("team.coordination.syncNamePlaceholder")}
                  onChange={(e) => setSyncName(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-panel px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-tertiary"
                />
                <button
                  type="button"
                  disabled={creatingSync || syncSections.length < 2}
                  onClick={() => void launchSyncGroup()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-40"
                >
                  {creatingSync && <Loader2 size={13} className="animate-spin" />}
                  {t("team.coordination.syncCreate")}
                </button>
              </div>
            </>
          )}
        </section>

        {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      </div>
    </div>,
    document.body,
  );
}
