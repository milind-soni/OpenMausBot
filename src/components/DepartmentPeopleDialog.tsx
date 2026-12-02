// A department's people: one list of the Organization's members, each ticked in or out, with a star for a Lead and a
// short role on a ticked row. On a Team Cloud the list is the access itself (server/department-access.ts): whoever is
// ticked sees and chats with the department's bots, and a Lead edits them and looks after this list. Admins and Leads
// can also pre-assign a teammate by email before they sign in; access activates automatically once they join.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp, Loader2, MailPlus, Star, Users, X } from "lucide-react";

import type { DepartmentPerson } from "../../shared/departments";
import { cn } from "@/lib/cn";
import { saveDepartmentMembers } from "@/lib/department-api";
import { departmentPeopleRows, departmentPeopleToSave, personKey, preassignDepartmentPerson, type OrganizationMember, type PersonRow } from "@/lib/department-people";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

export function DepartmentPeopleDialog({ section, onClose }: { section: string; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const state = useStoreSelector((s) => ({ departmentMeta: s.departmentMeta, config: s.config }), sameFields);
  const team = Boolean(state.config?.team);
  const [saved] = useState<DepartmentPerson[]>(() => state.departmentMeta.members[section] ?? []);
  const [members, setMembers] = useState<OrganizationMember[]>([]);
  const [added, setAdded] = useState<PersonRow[]>([]);
  const [picked, setPicked] = useState(() => new Map(saved.map((person) => [personKey(person), { role: person.role ?? "", lead: person.lead === true }])));
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteError, setInviteError] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState({ above: false, below: false });
  const dialog = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The Organization's members arrive after the dialog opens: until a row can take it, the dialog holds the focus.
    (dialog.current?.querySelector<HTMLElement>("[data-person-row] button") ?? dialog.current)?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);

  useEffect(() => {
    if (!team) return;
    let alive = true;
    void api<{ people?: OrganizationMember[] }>("/api/team/people")
      .then((res) => { if (alive && Array.isArray(res.people)) setMembers(res.people); })
      .catch(() => {});
    return () => { alive = false; };
  }, [team]);

  const rows = useMemo(() => {
    const base = departmentPeopleRows(members, saved);
    if (added.length === 0) return base;
    const seen = new Set(base.map((row) => row.id));
    return [...base, ...added.filter((row) => !seen.has(row.id))];
  }, [members, saved, added]);

  const measure = () => {
    const box = list.current;
    if (!box) return;
    const above = box.scrollTop > 1, below = box.scrollTop + box.clientHeight < box.scrollHeight - 1;
    setMore((now) => (now.above === above && now.below === below ? now : { above, below }));
  };
  useEffect(measure, [rows.length, picked]);

  const toggle = (row: PersonRow) => setPicked((previous) => {
    const next = new Map(previous);
    if (next.has(row.id)) next.delete(row.id);
    else {
      const before = saved.find((person) => personKey(person) === row.id);
      next.set(row.id, { role: before?.role ?? "", lead: false });
    }
    return next;
  });
  const change = (id: string, patch: Partial<{ role: string; lead: boolean }>) => setPicked((previous) => {
    const now = previous.get(id);
    if (!now) return previous;
    return new Map(previous).set(id, { ...now, ...patch });
  });

  const addByEmail = () => {
    setInviteError("");
    const result = preassignDepartmentPerson({ email: inviteEmail }, rows);
    if (!result.ok) {
      setInviteError(t("team.people.invalidEmail"));
      return;
    }
    if (!result.existingId) {
      setAdded((previous) => [...previous, result.row]);
    }
    setPicked((previous) => {
      if (previous.has(result.row.id)) return previous;
      return new Map(previous).set(result.row.id, { role: "", lead: false });
    });
    setInviteEmail("");
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await saveDepartmentMembers(section, departmentPeopleToSave(rows, picked, saved));
      dispatch({ type: "departmentMeta", departmentMeta: result.departmentMeta });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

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
        tabIndex={-1}
        className="flex max-h-[90vh] w-full max-w-[480px] flex-col rounded-2xl border outline-none border-hairline/50 bg-panel p-5 text-ink shadow-2xl"
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
          if (event.key === "Escape" && !saving) { event.stopPropagation(); onClose(); }
        }}
      >
        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Users size={18} className="shrink-0 text-accent" />
            <h2 id="department-people-title" className="truncate text-[17px] font-semibold">
              {t("team.people.title", { name: section })}
            </h2>
          </div>
          <button aria-label={t("team.closeDialog")} disabled={saving} onClick={onClose} className="rounded-lg p-1.5 text-ink-secondary hover:bg-raised">
            <X size={18} />
          </button>
        </div>

        <p className="mb-3 text-[13px] leading-relaxed text-ink-secondary">
          {t(team ? "team.people.intro" : "team.people.introLocal", { name: section })}
        </p>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            addByEmail();
          }}
          className="mb-3"
        >
          <div className="flex items-center gap-1.5">
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-hairline/50 bg-inset/60 px-2.5 focus-within:border-accent/60">
              <MailPlus size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
              <input
                type="email"
                value={inviteEmail}
                disabled={saving}
                data-preassign-email
                aria-label={t("team.people.addEmailLabel")}
                placeholder={t("team.people.addEmailPlaceholder")}
                onChange={(event) => {
                  setInviteEmail(event.target.value);
                  if (inviteError) setInviteError("");
                }}
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary"
              />
            </label>
            <button
              type="submit"
              disabled={saving || !inviteEmail.trim()}
              data-preassign-submit
              className="h-9 shrink-0 rounded-lg border border-hairline/60 bg-raised px-3 text-[12px] font-medium text-ink transition-colors hover:bg-raised/80 disabled:opacity-40"
            >
              {t("team.people.addEmailAction")}
            </button>
          </div>
          {inviteError ? (
            <p role="alert" className="mt-1 text-[12px] text-danger">{inviteError}</p>
          ) : (
            <p className="mt-1 text-[11px] text-ink-secondary">
              {t(team ? "team.people.addEmailHint" : "team.people.addEmailHintLocal", { name: section })}
            </p>
          )}
        </form>

        {rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-hairline/50 px-3 py-6 text-center text-[13px] text-ink-secondary">
            {t("team.people.empty")}
          </div>
        ) : (
          <div className="relative min-h-0 overflow-hidden rounded-xl border border-hairline/50 bg-inset/60">
            <div ref={list} onScroll={measure} data-people-list="" className="max-h-[min(46vh,360px)] overflow-y-scroll overscroll-contain p-1.5">
              {rows.map((row) => {
                const choice = picked.get(row.id);
                const pendingSignIn = team && row.outside && Boolean(row.email);
                return (
                  <div key={row.id} data-person-row={row.id} data-person-pending={pendingSignIn ? "true" : undefined} className={cn("flex items-center gap-1 rounded-lg pr-1", choice ? "bg-accent/10" : "hover:bg-raised/70")}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={Boolean(choice)}
                      disabled={saving}
                      onClick={() => toggle(row)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", choice ? "border-accent bg-accent text-white" : "border-hairline bg-panel")}>
                        {choice && <Check size={11} aria-hidden="true" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="min-w-0 break-words text-[14px] font-medium leading-5 text-ink">{row.name}</span>
                          {pendingSignIn && (
                            <span className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                              {t("team.people.pendingBadge")}
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[12px] leading-4 text-ink-secondary">
                          {pendingSignIn
                            ? row.email
                            : row.outside
                              ? t("team.people.outside")
                              : row.email}
                        </span>
                      </span>
                    </button>
                    {choice && (
                      <input
                        value={choice.role}
                        maxLength={80}
                        disabled={saving}
                        aria-label={t("team.people.roleFor", { name: row.name })}
                        placeholder={t("team.people.rolePlaceholder")}
                        onChange={(event) => change(row.id, { role: event.target.value })}
                        className="h-8 w-[118px] shrink-0 rounded-lg border border-hairline/50 bg-panel px-2 text-[12px] text-ink placeholder:text-ink-tertiary"
                      />
                    )}
                    {choice && (
                      <button
                        type="button"
                        disabled={saving}
                        aria-pressed={choice.lead}
                        title={t("team.people.lead")}
                        aria-label={t("team.people.leadFor", { name: row.name })}
                        onClick={() => change(row.id, { lead: !choice.lead })}
                        className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-raised", choice.lead ? "text-accent" : "text-ink-tertiary hover:text-ink")}
                      >
                        <Star size={15} fill={choice.lead ? "currentColor" : "none"} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            {more.above && <div aria-hidden="true" data-people-more="above" className="pointer-events-none absolute inset-x-0 top-0 flex h-9 items-start justify-center bg-gradient-to-b from-panel via-panel/80 to-transparent pt-0.5 text-ink-secondary"><ChevronUp size={16} /></div>}
            {more.below && <div aria-hidden="true" data-people-more="below" className="pointer-events-none absolute inset-x-0 bottom-0 flex h-9 items-end justify-center bg-gradient-to-t from-panel via-panel/80 to-transparent pb-0.5 text-ink-secondary"><ChevronDown size={16} /></div>}
          </div>
        )}

        {rows.length > 0 && (
          <div className="mt-2 flex items-center gap-1.5 text-[12px] text-ink-secondary">
            <span>{picked.size === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: picked.size })}</span>
            <span aria-hidden="true">·</span>
            <Star size={11} fill="currentColor" className="text-accent" aria-hidden="true" />
            <span>{t(team ? "team.people.leadHint" : "team.people.lead")}</span>
          </div>
        )}

        {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}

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
