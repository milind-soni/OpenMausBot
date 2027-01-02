import { bulkSnapshot, modelFingerprint } from "../../shared/bulk-model";
import { effortLabel } from "@/lib/effort-label";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { offeredEffortLevels } from "../../shared/wire";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { engineDisplayName } from "@/lib/engine-name";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { api } from "@/state/api";
import type { Bot, BotAnnouncement, InstanceInfo, ModelSelection } from "@/state/store";
import { sameFields, useStoreSource, useStoreSelector } from "@/state/store-select";
import { Select } from "./Select";

type Preset = { name: string; selection: ModelSelection };
type Result = { id: string; name: string; undo?: string; error?: string };
const button = "rounded-lg px-3 py-2 font-medium hover:bg-ink/5 disabled:opacity-40";
const primary = button + " bg-ink text-panel hover:bg-ink/90";
const field = "min-w-0 flex-1 rounded-lg bg-inset px-3 py-2";
const key = "omb.bulkModel.presets.v1";

function readPresets(): Preset[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved.filter(p => typeof p?.name === "string" &&
      typeof p.selection?.instanceId === "string" && typeof p.selection.model === "string" &&
      [p.selection.variant, p.selection.effort].every(v => v === undefined || typeof v === "string")) : [];
  } catch { return []; }
}

function account(instance: InstanceInfo) {
  return [engineDisplayName(instance), instance.snapshot.account?.email ?? instance.instanceId].join(" · ");
}

export default function BulkModels({ botId, onClose }: { botId?: string; onClose: () => void }) {
  const { bots, instances } = useStoreSelector(s => ({ bots: s.bots, instances: s.instances }), sameFields);
  const store = useStoreSource();
  const candidates = bots.filter(b => !isPlaceId(b.id) && !b.hidden && !b.movedTo);
  const [ids, setIds] = useState(() => new Set(botId ? [botId] : []));
  const [department, setDepartment] = useState("");
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [sync, setSync] = useState(false);
  const [selection, setSelection] = useState<ModelSelection>(() =>
    candidates.find(b => b.id === botId)?.modelSelection ?? { instanceId: "", model: "" });
  const [presets, setPresets] = useState(readPresets);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<Bot[]>();
  const [results, setResults] = useState<Result[]>();
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const close = () => { if (!pending.current) onClose(); };
  useModalDialog(dialog, close);

  const visible = candidates.filter(b => (!department || b.section === department) &&
    (!source || b.modelSelection.instanceId === source) && b.name.toLowerCase().includes(query.trim().toLowerCase()));
  const selected = candidates.filter(b => ids.has(b.id));
  const accounts = instances.filter(i => i.snapshot.state === "available" && i.snapshot.authenticated !== false &&
    !i.policy && !i.snapshot.authenticationUnavailableReason && i.models.options.length > 0);
  const target = accounts.find(i => i.instanceId === selection.instanceId);
  const model = target?.models.options.find(m => m.id === selection.model);
  const variants = target?.capabilities?.modelVariants ? model?.variants ?? [] : [];
  const levels = target?.capabilities?.modelVariants ? [] : offeredEffortLevels(target, selection.model);
  const valid = model && !model.orgBlocked && !model.needsCliUpdate && (!selection.effort || levels.includes(selection.effort)) &&
    (!selection.variant || variants.some(v => v.id === selection.variant));
  const describe = (m: ModelSelection) => {
    const instance = instances.find(i => i.instanceId === m.instanceId);
    return [instance ? account(instance) : m.instanceId, m.model, m.variant ?? m.effort ?? t("model.effort.default")].join(" · ");
  };
  function save(list: Preset[]) {
    try {
      localStorage.setItem(key, JSON.stringify(list));
      setPresets(list);
      setName("");
      setError("");
    } catch { setError(t("subagents.failed")); }
  }
  function toggle(rows: Bot[], checked: boolean) {
    const next = new Set(ids);
    for (const row of rows) { if (checked) next.add(row.id); else next.delete(row.id); }
    setIds(next);
  }
  async function apply(recover = false) {
    const batch = recover ? selected : review;
    if (!batch?.length || pending.current) return;
    if (recover) setReview(batch);
    pending.current = true;
    setSaving(true);
    const rows: Result[] = [];
    for (const bot of batch) {
      const previous = results?.find(row => row.id === bot.id);
      if (previous && !previous.undo) { rows.push(previous); continue; }
      const row = { id: bot.id, name: bot.name };
      try {
        if (recover) {
          const saved = await api<{ undo: string | null }>("/api/bots/" + bot.id + "/bulk-model", {
            method: "POST", timeoutMs: 30000, body: JSON.stringify({ recover: true }),
          });
          if (saved?.undo !== null && (typeof saved?.undo !== "string" || !saved.undo)) throw new Error(t("subagents.failed"));
          rows.push(saved.undo ? { ...row, undo: saved.undo } : { ...row, error: t("bulkModel.noUndo") });
          continue;
        }
        const current = () => store.getState().bots.find(candidate => candidate.id === bot.id);
        const initial = current();
        const response = await api<{ bot: BotAnnouncement; undo?: string; unchanged?: boolean }>("/api/bots/" + bot.id + "/bulk-model", {
          method: "POST", timeoutMs: 30000, body: JSON.stringify(previous ? { undo: previous.undo } :
            { selection, expected: modelFingerprint(bulkSnapshot(bot)), sync }),
        });
        if (response?.bot?.id !== bot.id || (!previous && !response.unchanged && typeof response.undo !== "string")) {
          throw new Error(t("subagents.failed"));
        }
        if (initial && current() === initial) store.dispatch({ type: "botPatched", bot: response.bot });
        rows.push(response.unchanged ? { ...row, error: t("teamSettings.row.unchanged") } : { ...row, undo: response.undo });
      } catch (cause) {
        const timedOut = !recover && cause instanceof Error && cause.name === "TimeoutError";
        const message = timedOut
          ? t("bulkModel.timeout", { action: t("bulkModel.recover") })
          : cause instanceof Error ? cause.message : t("subagents.failed");
        rows.push({ ...row, undo: previous?.undo, error: message });
      }
    }
    setResults(rows);
    pending.current = false;
    setSaving(false);
  }
  return createPortal(<div data-thread-overlay className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-3"
    onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div role="dialog" aria-modal="true" aria-label={t("bulkModel.title")} tabIndex={-1} ref={dialog}
      className="flex max-h-[90dvh] w-full max-w-xl flex-col rounded-2xl bg-panel p-5 text-[13px] text-ink shadow-2xl">
      <h2 className="mb-3 text-[16px] font-semibold">{t("bulkModel.title")}</h2>
      <div className="space-y-3 overflow-y-auto">
        {results ? <ul role="status">{results.map(row => <li key={row.id} className="border-b border-hairline/30 py-2">
          <strong>{row.name}</strong> · {row.error || (row.undo ? t("common.saved") : t("bulkModel.restored"))}
        </li>)}</ul> : review ? <>
          <div className="rounded-xl bg-inset p-3 font-medium">{describe(selection)}</div>
          <p>{t("bulkModel.fallback")}</p>
          <p>{sync ? t("bulkModel.sync") : t("bulkModel.future")}</p>
          {review.map(bot => <div key={bot.id}>
            <strong>{bot.name}</strong> · {bot.busy || bot.tasks?.some(task => task.busy) ? t("model.busy") : describe(bot.modelSelection)}
          </div>)}
        </> : <>
          <div className="grid gap-2 sm:grid-cols-2">
            <Select aria-label={t("botAccess.bulk.department")} value={department} onChange={e => setDepartment(e.target.value)}>
              <option value="">{t("botAccess.bulk.allDepartments")}</option>
              {Array.from(new Set(candidates.map(b => b.section))).map(d => d && <option key={d} value={d}>{d}</option>)}
            </Select>
            <Select aria-label={t("bulkModel.source")} value={source} onChange={e => setSource(e.target.value)}>
              <option value="">{t("bulkModel.source")}</option>
              {instances.map(i => <option key={i.instanceId} value={i.instanceId}>{account(i)}</option>)}
            </Select>
          </div>
          <div className="flex flex-wrap gap-1">
            <input className={field} aria-label={t("botAccess.bulk.search")} placeholder={t("botAccess.bulk.search")}
              value={query} onChange={e => setQuery(e.target.value)} />
            <button type="button" className={button} onClick={() => toggle(visible, true)}>{t("botAccess.bulk.selectAll")}</button>
            <button type="button" className={button} onClick={() => setIds(new Set())}>{t("botAccess.bulk.clear")}</button>
          </div>
          <div className="max-h-44 overflow-y-auto rounded-xl border border-hairline/40">
            {!visible.length && <p className="p-3">{t("botAccess.bulk.empty")}</p>}
            {visible.map(b => <label key={b.id} className="flex cursor-pointer items-center gap-3 p-2 hover:bg-ink/5">
              <input type="checkbox" checked={ids.has(b.id)} onChange={e => toggle([b], e.target.checked)} />
              <span className="min-w-0"><strong>{b.name}</strong> {b.section} {b.busy && t("subagents.running")}
                <span className="block break-words text-xs text-ink-secondary">{describe(b.modelSelection)}</span></span>
            </label>)}
          </div>
          <div className="grid gap-2 rounded-xl bg-card p-3">
            <Select aria-label={t("model.account")} value={target?.instanceId ?? ""} onChange={e => {
              const next = accounts.find(i => i.instanceId === e.target.value);
              if (next) setSelection({ instanceId: next.instanceId, model: next.models.default || next.models.options[0]!.id });
            }}>
              <option value="" disabled>{t("model.account")}</option>
              {accounts.map(i => <option key={i.instanceId} value={i.instanceId}>{account(i)}</option>)}
            </Select>
            <Select aria-label={t("model.simple.model")} disabled={!target} value={model?.id ?? ""}
              onChange={e => setSelection({ instanceId: selection.instanceId, model: e.target.value })}>
              <option value="" disabled>{t("model.simple.model")}</option>
              {target?.models.options.map(m => <option key={m.id} disabled={!!(m.orgBlocked || m.needsCliUpdate)} value={m.id}>{m.label}</option>)}
            </Select>
            {!!(levels.length || variants.length) && <Select aria-label={t("model.simple.reasoning")}
              value={selection.effort ?? selection.variant ?? ""} onChange={e => {
                const value = e.target.value;
                setSelection({ instanceId: selection.instanceId, model: selection.model,
                  ...(variants.length ? { variant: value || undefined } : { effort: levels.find(level => level === value) }) });
              }}>
              <option value="">{t("model.simple.reasoning")} · {t("model.effort.default")}</option>
              {levels.map(level => <option key={level} value={level}>{effortLabel(level)}</option>)}
              {variants.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
            </Select>}
            <div className="flex gap-2">
              <input className={field} placeholder={t("bulkModel.preset")} aria-label={t("bulkModel.preset")}
                maxLength={60} value={name} onChange={e => setName(e.target.value)} />
              <button type="button" className={button} disabled={!name.trim() || !valid || presets.some(p => p.name === name.trim())}
                onClick={() => save([...presets, { name: name.trim(), selection }])}>{t("common.save")}</button>
            </div>
            {presets.map(p => <div key={p.name} className="flex justify-between">
              <button type="button" className={button} onClick={() => setSelection(p.selection)}>{p.name}</button>
              <button type="button" className={button} onClick={() => save(presets.filter(item => item !== p))}>{t("common.delete")}</button>
            </div>)}
            {error && <p role="alert">{error}</p>}
            {selection.instanceId && !valid && <p role="alert">{describe(selection)} · {t("model.variant.unavailable")}</p>}
          </div>
          <label className="flex items-center gap-2"><input type="checkbox" checked={sync} onChange={e => setSync(e.target.checked)} />
            {t("bulkModel.sync")}</label>
        </>}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {!results && <span className="me-auto">{t("botAccess.bulk.selected", { count: selected.length })}</span>}
        {!review && <button type="button" className={button} disabled={saving || !selected.length}
          onClick={() => apply(true)}>{t("bulkModel.recover")}</button>}
        <button type="button" className={button} disabled={saving} onClick={close}>{t("common.close")}</button>
        {saving ? <span role="status">{t("botAccess.bulk.applying")}</span> : results ? (
          results.some(row => row.undo) && <button type="button" className={primary} onClick={() => apply()}>{t("common.undo")}</button>
        ) : review ? <>
          <button type="button" className={button} onClick={() => setReview(undefined)}>{t("phone.back")}</button>
          <button type="button" className={primary} disabled={!valid} onClick={() => apply()}>
            {review.length === 1 ? t("botAccess.bulk.applyOne") : t("botAccess.bulk.apply", { count: review.length })}
          </button>
        </> : <button type="button" className={primary} disabled={!valid || !selected.length}
          onClick={() => setReview(selected)}>{t("routines.run.review")}</button>}
      </div>
    </div>
  </div>, document.body);
}
