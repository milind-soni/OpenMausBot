import { useEffect, useRef, useState } from "react";
import { Folder } from "lucide-react";
import type { Automation } from "@/lib/automations";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { Select } from "../Select";

const endpoint = "/api/automation-folders";
type Membership = Record<string, string>;
const idOf = (item: Automation) => item.kind + ":" + item.id;

function membership(answer: { folders?: Membership }) {
  const values = answer?.folders;
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      Object.entries(values).some(([key, value]) => !/^(schedule|webhook|app):[\w-]{1,160}$/.test(key) || typeof value !== "string" || !value.trim() || value.length > 80)) return null;
  return values;
}

async function readFolders() {
  try {
    return membership(await api<{ folders: Membership }>(endpoint, { background: true })) ?? undefined;
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    return status === 401 || status === 403 ? null : undefined;
  }
}

export function useAutomationFolders(items: readonly Automation[]) {
  const [values, setValues] = useState<Membership | null>(null);
  const [filter, select] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const refresh = useRef<(() => void) | null>(null);
  const keys = items.map(idOf).sort().join("|");
  useEffect(() => {
    if (!keys) return;
    const load = async () => {
      if (pending.current) return;
      const request = ++generation.current;
      const next = await readFolders();
      if (request !== generation.current) return;
      setReadFailed(next === undefined);
      if (next !== undefined) setValues(next);
    };
    refresh.current = load;
    void load();
    window.addEventListener("focus", load);
    return () => { refresh.current = null; generation.current++; window.removeEventListener("focus", load); };
  }, [keys]);

  const of = (item: Automation) => values?.[idOf(item)] ?? "";
  const names = [...new Set(items.map(of).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const active = names.includes(filter) ? filter : "";
  async function move(item: Automation, folder: string) {
    if (pending.current || !values) return false;
    pending.current = true;
    const request = ++generation.current;
    setSaving(true);
    setFailed(false);
    setReadFailed(false);
    try {
      const body = JSON.stringify({ key: idOf(item), folder, previous: of(item) });
      const result = membership(await api<{ folders: Membership }>(endpoint, { method: "POST", body }));
      if (!result || (result[idOf(item)] ?? "") !== folder) throw new Error();
      if (request === generation.current) setValues(result);
      return true;
    } catch {
      setFailed(true);
      const current = await readFolders();
      if (request === generation.current && current !== undefined) setValues(current);
      return false;
    } finally {
      pending.current = false;
      setSaving(false);
      if (request !== generation.current) refresh.current?.();
    }
  }
  return { of, active, names, select, move, saving, failed, readFailed, ready: Boolean(values) };
}

type Folders = ReturnType<typeof useAutomationFolders>;

export function FolderFilter({ folders }: { folders: Folders }) {
  return <>
    {folders.names.length > 0 && <div className="mb-3 flex items-center gap-2 text-ink-secondary">
      <Folder size={16} aria-hidden="true" />
      <Select data-folder-filter="" aria-label={t("skillsFinder.allFolders")} size="sm" className="max-w-full"
        disabled={folders.saving} value={folders.active} onChange={event => folders.select(event.target.value)}>
        <option value="">{t("skillsFinder.allFolders")}</option>
        {folders.names.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>
    </div>}
    {folders.readFailed && folders.ready && <p role="alert" className="mb-3 text-[13px] text-danger">{t("error.plain.server")}</p>}
    {folders.failed && <p role="alert" className="mb-3 text-[13px] text-danger">{t("settings.privacy.failed")}</p>}
  </>;
}

export function FolderChoice({ folders, item, title }: { folders: Folders; item: Automation; title: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (!folders.ready) return null;
  if (draft !== null) return <form className="relative z-10 mt-2 flex flex-wrap items-center gap-2 text-[13px]" onSubmit={async event => {
    event.preventDefault();
    if (draft.trim() && await folders.move(item, draft.trim())) setDraft(null);
  }}>
    <input autoFocus aria-label={t("folder.name")} placeholder={t("folder.name")} value={draft} maxLength={80}
      className="min-w-0 rounded-lg bg-inset px-2 py-1 text-ink" disabled={folders.saving}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => { if (!folders.saving && event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); setDraft(null); } }} />
    <button type="submit" disabled={!draft.trim() || folders.saving} className="text-accent-text">{t("common.save")}</button>
    <button type="button" disabled={folders.saving} onClick={() => setDraft(null)}>{t("common.cancel")}</button>
  </form>;
  const name = folders.of(item);
  return <div className="mt-1 flex items-center gap-1 text-ink-secondary">
    <Folder size={13} aria-hidden="true" />
    <Select size="sm" variant="quiet" className="max-w-full" aria-label={t("folder.moveNamed", { title })}
      disabled={folders.saving} value={name ? "folder:" + name : ""}
      onChange={event => {
        const value = event.target.value;
        if (value === "new") setDraft("");
        else void folders.move(item, value.slice(7));
      }}>
      <option value="">{t("folder.none")}</option>
      {folders.names.map(folder => <option key={folder} value={"folder:" + folder}>{folder}</option>)}
      <option value="new">{t("folder.new")}</option>
    </Select>
  </div>;
}
