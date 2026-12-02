import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Loader2, Plus, Star, Trash2, UserPlus, Users, X } from "lucide-react";

import type { GrantedLevel } from "../../shared/bot-access";
import type { DepartmentPerson } from "../../shared/departments";
import { cn } from "@/lib/cn";
import { saveDepartmentMembers } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { api } from "@/state/store";
import { Select } from "./Select";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

interface TeamMemberOption {
  email: string;
  name?: string;
  role?: string;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function DepartmentPeopleDialog({ section, onClose }: { section: string; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const state = useStoreSelector((s) => ({ departmentMeta: s.departmentMeta, config: s.config }), sameFields);
  const initial = state.departmentMeta.members[section] ?? [];
  const [people, setPeople] = useState<DepartmentPerson[]>(initial);
  const [workspacePeople, setWorkspacePeople] = useState<TeamMemberOption[]>([]);
  const [customName, setCustomName] = useState("");
  const [customEmail, setCustomEmail] = useState("");
  const [customRole, setCustomRole] = useState("");
  const [customLead, setCustomLead] = useState(false);
  const [syncBotAccess, setSyncBotAccess] = useState(Boolean(state.config?.team));
  const [accessLevel, setAccessLevel] = useState<GrantedLevel>("chat");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.querySelector<HTMLElement>("input")?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);

  useEffect(() => {
    if (!state.config?.team) return;
    let alive = true;
    void api<{ people?: TeamMemberOption[] }>("/api/team/people")
      .then((res) => { if (alive && Array.isArray(res.people)) setWorkspacePeople(res.people); })
      .catch(() => {});
    return () => { alive = false; };
  }, [state.config?.team]);

  const hasEmail = (email: string) => {
    const target = email.trim().toLowerCase();
    return people.some((p) => (p.email ?? "").trim().toLowerCase() === target);
  };

  const toggleWorkspaceMember = (member: TeamMemberOption) => {
    const email = member.email.trim().toLowerCase();
    if (hasEmail(email)) {
      setPeople((prev) => prev.filter((p) => (p.email ?? "").trim().toLowerCase() !== email));
    } else {
      const displayName = member.name?.trim() || member.email;
      setPeople((prev) => [
        ...prev,
        { id: email, name: displayName, email, role: member.role && member.role !== "member" ? member.role : undefined },
      ]);
    }
  };

  const addCustomPerson = () => {
    const name = customName.trim();
    if (!name) return;
    const email = customEmail.trim().toLowerCase() || undefined;
    const role = customRole.trim() || undefined;
    const id = email ?? `person:${name.toLowerCase().replace(/\s+/g, "-")}:${Date.now()}`;
    setPeople((prev) => {
      if (email && prev.some((p) => (p.email ?? "").toLowerCase() === email)) {
        return prev.map((p) => (p.email ?? "").toLowerCase() === email ? { ...p, name, role, lead: customLead || p.lead } : p);
      }
      return [...prev, { id, name, ...(email ? { email } : {}), ...(role ? { role } : {}), ...(customLead ? { lead: true } : {}) }];
    });
    setCustomName("");
    setCustomEmail("");
    setCustomRole("");
    setCustomLead(false);
  };

  const toggleLead = (id: string) => {
    setPeople((prev) => prev.map((p) => p.id === id ? { ...p, lead: !p.lead } : p));
  };

  const removePerson = (id: string) => {
    setPeople((prev) => prev.filter((p) => p.id !== id));
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await saveDepartmentMembers(section, people, {
        syncBotAccess: Boolean(state.config?.team) && syncBotAccess,
        accessLevel,
      });
      dispatch({ type: "departmentMeta", departmentMeta: result.departmentMeta });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  const hasEmails = people.some((p) => Boolean(p.email?.includes("@"))) || initial.some((p) => Boolean(p.email?.includes("@")));

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="department-people-title"
        className="max-h-[90vh] w-full max-w-[480px] overflow-y-auto rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl"
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
          if (event.key === "Escape" && !saving) { event.stopPropagation(); onClose(); }
        }}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Users size={18} className="text-accent" />
            <h2 id="department-people-title" className="text-[17px] font-semibold">
              {t("team.people.title", { name: section })}
            </h2>
          </div>
          <button aria-label={t("team.closeDialog")} disabled={saving} onClick={onClose} className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised">
            <X size={18} />
          </button>
        </div>

        <p className="mb-4 text-[13px] leading-relaxed text-ink-secondary">
          {t("team.people.intro", { name: section })}
        </p>

        {workspacePeople.length > 0 && (
          <div className="mb-4">
            <div className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t("team.people.workspaceMembers")}</div>
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-hairline/40 bg-inset/60 p-1.5">
              {workspacePeople.map((member) => {
                const selected = hasEmail(member.email);
                const label = member.name?.trim() || member.email;
                return (
                  <button
                    key={member.email}
                    type="button"
                    disabled={saving}
                    onClick={() => toggleWorkspaceMember(member)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors",
                      selected ? "bg-accent/12 text-ink" : "text-ink-secondary hover:bg-raised/70 hover:text-ink",
                    )}
                  >
                    <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", selected ? "border-accent bg-accent text-white" : "border-hairline")}>
                      {selected && <Check size={11} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">{label}</span>
                    <span className="truncate text-[11px] text-ink-tertiary">{member.email}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="mb-4 rounded-xl border border-hairline/40 bg-inset/50 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-ink-secondary">
            <UserPlus size={13} />
            {t("team.people.addCustom")}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              value={customName}
              maxLength={120}
              disabled={saving}
              placeholder={t("team.people.namePlaceholder")}
              onChange={(e) => setCustomName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !imeComposing(e.nativeEvent)) { e.preventDefault(); addCustomPerson(); } }}
              className="rounded-lg border border-hairline/50 bg-panel px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-tertiary"
            />
            <input
              value={customRole}
              maxLength={80}
              disabled={saving}
              placeholder={t("team.people.rolePlaceholder")}
              onChange={(e) => setCustomRole(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !imeComposing(e.nativeEvent)) { e.preventDefault(); addCustomPerson(); } }}
              className="rounded-lg border border-hairline/50 bg-panel px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-tertiary"
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              value={customEmail}
              maxLength={200}
              disabled={saving}
              placeholder={t("team.people.emailPlaceholder")}
              onChange={(e) => setCustomEmail(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !imeComposing(e.nativeEvent)) { e.preventDefault(); addCustomPerson(); } }}
              className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-panel px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-tertiary"
            />
            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline/40 bg-panel px-2.5 py-1.5 text-[12px] text-ink-secondary">
              <input type="checkbox" checked={customLead} disabled={saving} onChange={(e) => setCustomLead(e.target.checked)} className="accent-accent" />
              {t("team.people.lead")}
            </label>
            <button
              type="button"
              disabled={saving || !customName.trim()}
              onClick={addCustomPerson}
              className="inline-flex items-center gap-1 rounded-lg bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-control disabled:opacity-40"
            >
              <Plus size={13} /> {t("common.add")}
            </button>
          </div>
        </div>

        <div className="mb-3">
          <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-ink-secondary">
            <span>{people.length === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: people.length })}</span>
          </div>
          {people.length === 0 ? (
            <div className="rounded-xl border border-dashed border-hairline/50 px-3 py-4 text-center text-[12px] text-ink-tertiary">
              {t("team.people.empty")}
            </div>
          ) : (
            <div className="max-h-48 space-y-1.5 overflow-y-auto">
              {people.map((person) => (
                <div key={person.id} className="flex items-center gap-2.5 rounded-xl border border-hairline/40 bg-card px-3 py-2">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent">
                    {initialsOf(person.name)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-ink">{person.name}</span>
                      {person.lead && (
                        <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          {t("team.people.lead")}
                        </span>
                      )}
                    </div>
                    {(person.role || person.email) && (
                      <div className="truncate text-[11px] text-ink-tertiary">
                        {[person.role, person.email].filter(Boolean).join(" · ")}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    title={t("team.people.lead")}
                    onClick={() => toggleLead(person.id)}
                    className={cn("rounded-lg p-1.5 transition-colors", person.lead ? "text-accent hover:bg-raised" : "text-ink-tertiary hover:bg-raised hover:text-ink")}
                  >
                    <Star size={14} fill={person.lead ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    aria-label={t("team.people.remove", { name: person.name })}
                    onClick={() => removePerson(person.id)}
                    className="rounded-lg p-1.5 text-ink-tertiary hover:bg-danger/10 hover:text-danger"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {state.config?.team && hasEmails && (
          <div className="mb-3 rounded-xl border border-hairline/40 bg-inset/50 p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={syncBotAccess}
                disabled={saving}
                onChange={(e) => setSyncBotAccess(e.target.checked)}
                className="mt-0.5 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-ink">{t("team.people.syncAccess", { name: section })}</div>
                <div className="text-[11px] text-ink-tertiary">{t("team.people.syncAccessHint")}</div>
              </div>
              {syncBotAccess && (
                <Select
                  size="sm"
                  value={accessLevel}
                  disabled={saving}
                  onChange={(e) => setAccessLevel(e.target.value as GrantedLevel)}
                  className="shrink-0"
                >
                  <option value="view">{t("team.people.levelView")}</option>
                  <option value="chat">{t("team.people.levelChat")}</option>
                  <option value="edit">{t("team.people.levelEdit")}</option>
                </Select>
              )}
            </label>
          </div>
        )}

        {error && <p role="alert" className="mb-3 text-[13px] text-danger">{error}</p>}

        <div className="mt-4 flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised">
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void save()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-40"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            {saving ? t("team.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
