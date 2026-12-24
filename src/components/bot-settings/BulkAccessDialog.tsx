import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/state/api";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { cn } from "@/lib/cn";
import { botInDepartment, filterableDepartments, GENERAL_DEPARTMENT } from "@/lib/department-filter";
import { ConfirmDialog } from "../ConfirmDialog";
import { Layer, useIsTopLayer } from "../Layer";
import { Select } from "../Select";
import { inputCls } from "./field";

interface ApplyResponse {
  bots: Bot[];
  changed: number;
  undoToken: string | null;
}

type Widening = Array<{ id: string; name: string }>;

export function BulkAccessDialog({ bot, bots, sections = [], onClose }: { bot: Bot; bots: readonly Bot[]; sections?: readonly string[]; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const isTopLayer = useIsTopLayer();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [department, setDepartment] = useState("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [widening, setWidening] = useState<Widening | null>(null);
  const [undoToken, setUndoToken] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const departments = useMemo(() => filterableDepartments(bots, sections), [bots, sections]);

  const candidates = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return bots.filter((one) => one.id !== bot.id && !one.hidden && botInDepartment(one, department) && (!needle || one.name.toLowerCase().includes(needle)));
  }, [bot.id, bots, department, query]);
  const visibleSelected = candidates.filter((one) => selected.has(one.id)).length;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    searchRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
      else dialogRef.current?.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || imeComposing(event)) return;
      if (isTopLayer() && !widening && !busy && !undoing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, isTopLayer, onClose, undoing, widening]);

  const toggle = (id: string) => {
    setResult(null);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleVisible = () => {
    setResult(null);
    setSelected((current) => {
      const next = new Set(current);
      const all = candidates.length > 0 && candidates.every((one) => next.has(one.id));
      for (const one of candidates) {
        if (all) next.delete(one.id);
        else next.add(one.id);
      }
      return next;
    });
  };
  const apply = async (confirmWiden = false) => {
    setBusy(true);
    setError(null);
    try {
      const response = await api<ApplyResponse>("/api/bots/access/bulk-apply", {
        method: "POST",
        body: JSON.stringify({ sourceBotId: bot.id, targetBotIds: [...selected], confirmWiden }),
      });
      for (const updated of response.bots) dispatch({ type: "updateBot", botId: updated.id, patch: updated });
      setWidening(null);
      setUndoToken(response.undoToken);
      setResult(response.changed === 1 ? t("botAccess.bulk.doneOne") : response.changed ? t("botAccess.bulk.done", { count: response.changed }) : t("botAccess.bulk.none"));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409 && caught.body?.code === "confirm_widen") {
        setWidening((caught.body.widening as Widening | undefined) ?? []);
        return;
      }
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  const undo = async () => {
    if (!undoToken) return;
    setUndoing(true);
    setError(null);
    try {
      const response = await api<{ bots: Bot[]; restored: number }>("/api/bots/access/bulk-undo", {
        method: "POST",
        body: JSON.stringify({ token: undoToken }),
      });
      for (const updated of response.bots) dispatch({ type: "updateBot", botId: updated.id, patch: updated });
      setUndoToken(null);
      setResult(t("botAccess.bulk.undone"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setUndoing(false);
    }
  };

  return (
    <Layer modal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6" onMouseDown={(event) => event.target === event.currentTarget && !busy && !undoing && !widening && onClose()}>
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="bulk-access-title" tabIndex={-1} data-look="dialog"
          className="flex max-h-[min(44rem,calc(100dvh-2rem))] w-full max-w-[500px] flex-col rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl">
          <div className="text-[16px] font-semibold" id="bulk-access-title">{t("botAccess.bulk.title")}</div>
          <p className="mt-1 text-[13px] leading-5 text-ink-secondary">{t("botAccess.bulk.description", { name: bot.name })}</p>
          {result ? (
            <>
              <div role="status" className="mt-5 rounded-xl bg-inset px-3 py-3 text-[13px] text-ink">{result}</div>
              {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
              <div className="mt-5 flex justify-end gap-2">
                {undoToken && <button type="button" disabled={undoing} onClick={() => void undo()} className="rounded-full bg-control px-4 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50">{undoing ? t("botAccess.bulk.undoing") : t("botAccess.bulk.undo")}</button>}
                <button type="button" onClick={onClose} className="rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white hover:brightness-110">{t("botAccess.bulk.close")}</button>
              </div>
            </>
          ) : (
            <>
              {departments.names.length + (departments.hasGeneral ? 1 : 0) > 1 && (
                <label className="mt-4 block">
                  <span className="mb-1 block text-[12px] font-medium text-ink-secondary">{t("botAccess.bulk.department")}</span>
                  <Select value={department} onChange={(event) => { setDepartment(event.target.value); setResult(null); }} className="w-full" aria-label={t("botAccess.bulk.department")}>
                    <option value="all">{t("botAccess.bulk.allDepartments")}</option>
                    {departments.names.map((name) => <option key={name} value={name}>{name}</option>)}
                    {departments.hasGeneral && <option value={GENERAL_DEPARTMENT}>{t("automations.generalDepartment")}</option>}
                  </Select>
                </label>
              )}
              <div className="mt-4 flex items-center gap-2">
                <input ref={searchRef} type="search" className={cn(inputCls, "min-w-0 flex-1")} aria-label={t("botAccess.bulk.search")}
                  placeholder={t("botAccess.bulk.search")} value={query} onChange={(event) => setQuery(event.target.value)} />
                <button type="button" onClick={toggleVisible} disabled={!candidates.length} className="shrink-0 rounded-lg px-2 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40">
                  {candidates.length > 0 && visibleSelected === candidates.length ? t("botAccess.bulk.clear") : t("botAccess.bulk.selectAll")}
                </button>
              </div>
              <div className="mt-3 min-h-0 flex-1 overflow-y-auto rounded-xl border border-hairline/40 bg-inset">
                {!candidates.length ? <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">{t("botAccess.bulk.empty")}</div>
                  : candidates.map((one) => <label key={one.id} className="flex cursor-pointer items-center gap-2.5 border-b border-hairline/30 px-3 py-2.5 last:border-b-0 hover:bg-raised/60">
                    <input type="checkbox" checked={selected.has(one.id)} onChange={() => toggle(one.id)} />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{one.name}</span>
                  </label>)}
              </div>
              {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
              <div className="mt-4 flex items-center justify-between gap-3">
                <span className="text-[12px] text-ink-secondary">{t("botAccess.bulk.selected", { count: selected.size })}</span>
                <div className="flex gap-2">
                  <button type="button" disabled={busy} onClick={onClose} className="rounded-full px-4 py-2 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50">{t("botAccess.bulk.cancel")}</button>
                  <button type="button" disabled={busy || selected.size === 0} onClick={() => void apply()} className="rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50">
                    {busy ? t("botAccess.bulk.applying") : selected.size === 1 ? t("botAccess.bulk.applyOne") : t("botAccess.bulk.apply", { count: selected.size })}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      <ConfirmDialog open={widening !== null} tone="neutral" title={t("botAccess.bulk.widenTitle")}
        body={t("botAccess.bulk.widenBody", { names: (widening ?? []).map((one) => one.name).join(", ") })}
        confirmLabel={t("botAccess.bulk.widenConfirm")} onCancel={() => setWidening(null)} onConfirm={() => void apply(true)} pending={busy} />
    </Layer>
  );
}
