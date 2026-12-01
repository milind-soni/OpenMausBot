// Growth99 customization: Settings → People → Department access. Admins make roles (named lists of people) and give
// each department to roles; the server then shows that department's bots only to those people and to admins.
// Text is plain English on purpose: it stays out of upstream's locale files, so upstream merges never conflict there.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Building2, Loader2, Plus, Shield, Trash2, X } from "lucide-react";

import { api } from "@/state/api";
import { Card } from "@/components/SettingsPrimitives";

export interface AccessRole { id: string; name: string; members: string[] }
export interface AccessDepartment { name: string; roles: string[] | null; bots: number }
export interface AccessState {
  roles: AccessRole[];
  departments: AccessDepartment[];
  people?: { admins: string[]; members: string[] };
  error?: string | null;
}

export const BASE = "/api/growth99/department-access";
const ENTRY = /^(?:[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+|@[^\s@,;<>"]+\.[^\s@,;<>"]+)$/;

export function departmentLabel(name: string): string {
  return name || "General";
}

export function DepartmentAccessCard() {
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newRole, setNewRole] = useState("");

  const load = useCallback(async () => {
    try {
      setState(await api<AccessState>(BASE));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const send = async (path: string, method: string, body?: unknown): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const next = await api<AccessState>(`${BASE}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      setState((current) => ({ ...current, ...next, people: current?.people ?? next.people }));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const known = useMemo(() => [...new Set(state?.people?.members ?? [])].sort(), [state?.people]);

  if (!state && !error) return <Card title="Department access"><p className="text-[13px] text-ink-secondary"><Loader2 size={13} className="mr-1 inline animate-spin" />Loading…</p></Card>;

  return (
    <Card title="Department access" subtitle="Make roles, then give each department to roles. Only people in those roles, and admins, see that department's bots.">
      <div data-growth99="department-access" className="flex flex-col gap-5">
        {(error || state?.error) && <p role="alert" className="rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 text-[12px] text-danger">{error ?? state?.error}</p>}

        <section aria-label="Roles" className="flex flex-col gap-3">
          <h4 className="flex items-center gap-1.5 text-[13px] font-medium text-ink"><Shield size={14} />Roles</h4>
          {state?.roles.length === 0 && <p className="text-[12px] text-ink-secondary">No roles yet. Add one, for example "DevOps" or "Infra".</p>}
          {state?.roles.map((role) => (
            <RoleRow key={role.id} role={role} known={known} busy={busy}
              onSave={(patch) => send(`/roles/${role.id}`, "PATCH", patch)}
              onDelete={() => { if (window.confirm(`Delete the role "${role.name}"? Departments given only to it become visible to admins only.`)) void send(`/roles/${role.id}`, "DELETE"); }} />
          ))}
          <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (!newRole.trim()) return;
            void send("/roles", "POST", { name: newRole, members: [] }).then((ok) => { if (ok) setNewRole(""); });
          }}>
            <input value={newRole} onChange={(e) => setNewRole(e.target.value)} placeholder="New role name, e.g. DevOps" aria-label="New role name" disabled={busy}
              className="min-w-[14rem] flex-1 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50" />
            <button type="submit" disabled={busy || !newRole.trim()} className="ui-button ui-button-primary"><Plus size={13} />Add role</button>
          </form>
        </section>

        <section aria-label="Departments" className="flex flex-col gap-2">
          <h4 className="flex items-center gap-1.5 text-[13px] font-medium text-ink"><Building2 size={14} />Departments</h4>
          <p className="text-[12px] text-ink-secondary">"Everyone" keeps a department as it is today. "Only these roles" shows its bots only to people in the ticked roles, and to admins. Ticking no role means admins only.</p>
          <ul className="flex flex-col divide-y divide-hairline/40 rounded-lg border border-hairline/40">
            {state?.departments.map((department) => (
              <DepartmentRow key={department.name || "(general)"} department={department} roles={state.roles} busy={busy}
                onChange={(roles) => void send("/departments", "PUT", { department: department.name, roles })} />
            ))}
          </ul>
        </section>

        <p className="text-[12px] leading-relaxed text-ink-secondary">
          Admins always see every bot. A bot moved into a department follows that department's roles at once. Bots in
          different departments with different roles cannot hand work to each other or share a room, so nothing one
          department's bot says reaches the other department.
        </p>
      </div>
    </Card>
  );
}

function RoleRow({ role, known, busy, onSave, onDelete }: {
  role: AccessRole;
  known: string[];
  busy: boolean;
  onSave(patch: { name?: string; members?: string[] }): Promise<boolean>;
  onDelete(): void;
}) {
  const [draft, setDraft] = useState("");
  const [name, setName] = useState(role.name);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setName(role.name), [role.name]);
  const listId = `g99-people-${role.id}`;

  const add = async () => {
    const entry = draft.trim().toLowerCase();
    if (!ENTRY.test(entry)) { setInvalid(true); return; }
    setInvalid(false);
    if (role.members.includes(entry)) { setDraft(""); return; }
    if (await onSave({ members: [...role.members, entry] })) setDraft("");
  };

  return (
    <div data-role={role.id} className="rounded-lg border border-hairline/40 p-3">
      <div className="flex items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label={`Name of role ${role.name}`} disabled={busy}
          onBlur={() => { if (name.trim() && name.trim() !== role.name) void onSave({ name }); else setName(role.name); }}
          className="min-w-0 flex-1 rounded-md bg-transparent px-1 py-0.5 text-[13px] font-medium text-ink focus:bg-inset focus:outline-none" />
        <span className="text-[12px] text-ink-secondary">{role.members.length} {role.members.length === 1 ? "person" : "people"}</span>
        <button type="button" onClick={onDelete} disabled={busy} aria-label={`Delete role ${role.name}`} title="Delete role"
          className="rounded-md p-1.5 text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"><Trash2 size={14} /></button>
      </div>
      <ul className="mt-2 flex flex-wrap gap-1.5">
        {role.members.map((entry) => (
          <li key={entry} className="flex items-center gap-1 rounded-full bg-ink/[0.06] py-0.5 pl-2.5 pr-1 text-[12px] text-ink">
            {entry}
            <button type="button" disabled={busy} aria-label={`Remove ${entry} from ${role.name}`}
              onClick={() => void onSave({ members: role.members.filter((other) => other !== entry) })}
              className="rounded-full p-0.5 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"><X size={12} /></button>
          </li>
        ))}
      </ul>
      <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <input value={draft} onChange={(e) => { setDraft(e.target.value); setInvalid(false); }} list={listId} disabled={busy}
          placeholder="name@company.com or @team.company.com" aria-label={`Add a person to ${role.name}`}
          className="min-w-[14rem] flex-1 rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50" />
        <datalist id={listId}>{known.filter((entry) => !role.members.includes(entry)).map((entry) => <option key={entry} value={entry} />)}</datalist>
        <button type="submit" disabled={busy || !draft.trim()} className="ui-button"><Plus size={13} />Add</button>
      </form>
      {invalid && <p role="alert" className="mt-1 text-[12px] text-danger">Type an email address, or @domain for everyone there.</p>}
    </div>
  );
}

function DepartmentRow({ department, roles, busy, onChange }: {
  department: AccessDepartment;
  roles: AccessRole[];
  busy: boolean;
  onChange(roles: string[] | null): void;
}) {
  const restricted = department.roles !== null;
  const chosen = department.roles ?? [];
  const label = departmentLabel(department.name);
  return (
    <li data-department={department.name} className="flex flex-col gap-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{label}</span>
        <span className="text-[12px] text-ink-secondary">{department.bots} {department.bots === 1 ? "bot" : "bots"}</span>
        <select value={restricted ? "roles" : "everyone"} disabled={busy} aria-label={`Who sees ${label}`}
          onChange={(e) => onChange(e.target.value === "roles" ? chosen : null)}
          className="rounded-md border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink focus:outline-none disabled:opacity-50">
          <option value="everyone">Everyone</option>
          <option value="roles">Only these roles</option>
        </select>
      </div>
      {restricted && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 pl-1">
          {roles.length === 0 && <span className="text-[12px] text-ink-secondary">Add a role above first. Until then only admins see this department.</span>}
          {roles.map((role) => (
            <label key={role.id} className="flex items-center gap-1.5 text-[12px] text-ink">
              <input type="checkbox" checked={chosen.includes(role.id)} disabled={busy}
                onChange={(e) => onChange(e.target.checked ? [...chosen, role.id] : chosen.filter((id) => id !== role.id))} />
              {role.name}
            </label>
          ))}
          {chosen.length === 0 && roles.length > 0 && <span className="text-[12px] text-warning">Admins only</span>}
        </div>
      )}
    </li>
  );
}
