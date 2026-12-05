import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, X } from "lucide-react";

import type { DepartmentPerson } from "../../shared/departments";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { saveDepartmentMembers } from "@/lib/department-api";
import { personForEmail, personKey, suggestPeople, withChange, withoutPerson, withPerson, type OrganizationMember } from "@/lib/department-people";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { MENU_ROW, MENU_SHEET } from "./menu-recipe";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";
import { PersonFace } from "./TeamOwner";

const NOBODY: DepartmentPerson[] = [];

const face = (name: string, email: string, size: number) => <PersonFace person={{ name, email, role: "" }} size={size} />;

type Choice = { kind: "member"; member: OrganizationMember } | { kind: "invite"; person: DepartmentPerson };

/** A department's people, changed one at a time and saved as each change is made. On a Team Cloud the list is the
 * access itself: its people see and chat with the department's bots, and a Lead edits them and looks after this list.
 * Someone added by an address that nobody in the Organization has gets that access once they sign in. */
export function DepartmentPeopleDialog({ section, onClose }: { section: string; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const { stored, team } = useStoreSelector((s) => ({ stored: s.departmentMeta.members[section] ?? NOBODY, team: Boolean(s.config?.team) }), sameFields);
  const [pending, setPending] = useState<DepartmentPerson[] | null>(null);
  const [members, setMembers] = useState<OrganizationMember[] | null>(null);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ key: string; title: string } | null>(null);
  const latest = useRef<DepartmentPerson[] | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const alive = useRef(true);
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const people = pending ?? stored;

  const titling = useRef<{ key: string; title: string } | null>(null);
  const editTitle = (next: { key: string; title: string } | null) => {
    titling.current = next;
    setEditing(next);
  };

  useModalDialog(dialog, () => {
    if (titling.current) return editTitle(null);
    onClose();
  });

  useEffect(() => {
    field.current?.focus();
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!team) return;
    void api<{ people?: OrganizationMember[] }>("/api/team/people")
      .then((res) => { if (alive.current) setMembers(Array.isArray(res.people) ? res.people : []); })
      .catch(() => { if (alive.current) setMembers([]); });
  }, [team]);

  const names = useMemo(() => new Map((members ?? []).map((member) => [member.email.trim().toLowerCase(), member.name?.trim() ?? ""])), [members]);
  const nameOf = (person: DepartmentPerson) => names.get(personKey(person)) || person.name;

  const choices = useMemo<Choice[]>(() => {
    const found: Choice[] = suggestPeople(members ?? [], people, query).map((member) => ({ kind: "member", member }));
    if (found.length > 0) return found;
    const typed = personForEmail(members ?? [], query);
    return typed && !people.some((person) => personKey(person) === personKey(typed)) ? [{ kind: "invite", person: typed }] : [];
  }, [members, people, query]);
  const active = Math.min(highlight, Math.max(choices.length - 1, 0));

  /** Shows the change at once, then saves the whole list. Saves run one after another, and one that a newer change
   * has overtaken is skipped. A save that fails puts back what the server last kept. */
  const change = (edit: (now: DepartmentPerson[]) => DepartmentPerson[]) => {
    const next = edit(latest.current ?? stored);
    latest.current = next;
    setPending(next);
    setError("");
    queue.current = queue.current.then(async () => {
      if (latest.current !== next) return;
      try {
        const result = await saveDepartmentMembers(section, next.map((person) => ({ ...person, name: nameOf(person) })));
        dispatch({ type: "departmentMeta", departmentMeta: result.departmentMeta });
        if (latest.current === next) {
          latest.current = null;
          if (alive.current) setPending(null);
        }
      } catch {
        latest.current = null;
        if (!alive.current) return;
        setPending(null);
        setError(t("team.people.saveFailed"));
      }
    });
  };

  const add = (choice: Choice) => {
    const person = choice.kind === "member"
      ? { id: choice.member.email, name: choice.member.name || choice.member.email, email: choice.member.email }
      : choice.person;
    change((now) => withPerson(now, person));
    setQuery("");
    setHighlight(0);
    field.current?.focus();
  };

  const submit = () => {
    const choice = choices[active];
    if (choice) return add(choice);
    if (!query.trim()) return;
    setError(t(team ? "team.people.noMatch" : "team.people.invalidEmail"));
  };

  const saveTitle = () => {
    const edit = titling.current;
    if (!edit) return;
    const now = people.find((person) => personKey(person) === edit.key);
    if (now && (now.role ?? "") !== edit.title.trim()) change((list) => withChange(list, edit.key, { role: edit.title }));
    editTitle(null);
  };

  const listId = `${id}-choices`;
  const optionId = (index: number) => `${id}-choice-${index}`;
  const open = choices.length > 0;

  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        data-department-people={section}
        className="ui-modal flex max-h-[min(40rem,calc(100dvh-2rem))] w-full max-w-[440px] flex-col text-ink outline-none"
      >
        <div className="flex items-start gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0 flex-1">
            <h2 id={`${id}-title`} className="truncate text-[20px] font-semibold leading-7 tracking-[-0.01em]">{t("team.people.title", { name: section })}</h2>
            <p data-people-count className="text-[12px] leading-4 tabular-nums text-ink-tertiary">
              {people.length === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: people.length })}
            </p>
          </div>
          <button type="button" aria-label={t("common.close")} title={t("common.close")} onClick={onClose} className="ui-icon-button -me-1.5 -mt-1 hover:bg-ink/[0.06]">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="px-5">
          <div className="relative">
            <input
              ref={field}
              type="text"
              role="combobox"
              dir="auto"
              autoComplete="off"
              spellCheck={false}
              value={query}
              data-people-add
              aria-label={t(team ? "team.people.addLabel" : "team.people.addLabelLocal")}
              placeholder={t(team ? "team.people.addLabel" : "team.people.addLabelLocal")}
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              aria-activedescendant={open ? optionId(active) : undefined}
              aria-autocomplete="list"
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(event) => { setQuery(event.target.value); setHighlight(0); if (error) setError(""); }}
              onKeyDown={(event) => {
                if (imeComposing(event.nativeEvent)) return;
                if (event.key === "Enter") { event.preventDefault(); submit(); }
              else if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); }
                else if (event.key === "ArrowDown" && open) { event.preventDefault(); setHighlight((active + 1) % choices.length); }
                else if (event.key === "ArrowUp" && open) { event.preventDefault(); setHighlight((active - 1 + choices.length) % choices.length); }
              }}
              className="h-9 w-full rounded-lg border border-hairline bg-inset px-3 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus"
            />
            {open && (
              <ul id={listId} role="listbox" data-people-choices aria-label={t(team ? "team.people.addLabel" : "team.people.addLabelLocal")}
                className={cn(MENU_SHEET, "absolute inset-x-0 top-full z-10 mt-1")}>
                {choices.map((choice, index) => {
                  const email = choice.kind === "member" ? choice.member.email : choice.person.email ?? "";
                  const name = choice.kind === "member" ? choice.member.name || email : choice.person.name;
                  return (
                    <li
                      key={email}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === active}
                      data-people-choice={email}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setHighlight(index)}
                      onClick={() => add(choice)}
                      className={cn(MENU_ROW, "h-auto min-h-[30px] cursor-default gap-2.5 py-1.5", index === active && "bg-ink/[0.06]")}
                    >
                      {face(name, email, 20)}
                      {choice.kind === "member" ? (
                        <span className="flex min-w-0 flex-1 items-baseline gap-2">
                          <span className="truncate font-medium">{name}</span>
                          <span className="min-w-0 truncate text-[12px] text-ink-tertiary">{email}</span>
                        </span>
                      ) : (
                        <span className="min-w-0 flex-1 truncate">{t("team.people.invite", { email })}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {error ? (
            <p id={`${id}-error`} role="alert" className="mt-1.5 text-[12px] leading-4 text-danger">{error}</p>
          ) : team ? (
            <p className={cn("mt-1.5 text-[12px] leading-4 text-ink-tertiary", open && "invisible")}>{t("team.people.addHint", { name: section })}</p>
          ) : null}
        </div>

        <ul data-people-list aria-label={t("team.people.title", { name: section })} className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {people.length === 0 && <li className="px-2 py-6 text-center text-[13px] text-ink-secondary">{t("team.people.none", { name: section })}</li>}
          {people.map((person) => {
            const key = personKey(person);
            const name = nameOf(person);
            const invited = team && members !== null && Boolean(person.email) && !names.has(key);
            const outside = team && members !== null && !person.email;
            const lead = person.lead === true;
            return (
              <li key={key} data-person-row={key} data-person-invited={invited ? "true" : undefined} data-person-lead={lead ? "true" : undefined}
                className="flex min-h-12 items-center gap-3 rounded-lg px-2 py-1.5">
                {face(name, person.email ?? key, 32)}
                <div className="min-w-0 flex-1">
                  {editing?.key === key ? (
                    <input
                      autoFocus
                      dir="auto"
                      maxLength={80}
                      value={editing.title}
                      data-person-title-field
                      aria-label={t("team.people.titleFor", { name })}
                      placeholder={t("team.people.titlePlaceholder")}
                      onChange={(event) => editTitle({ key, title: event.target.value })}
                      onKeyDown={(event) => { if (event.key === "Enter" && !imeComposing(event.nativeEvent)) { event.preventDefault(); saveTitle(); } }}
                      onBlur={saveTitle}
                      className="h-7 w-full rounded-lg border border-hairline bg-inset px-2 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus"
                    />
                  ) : (
                    <p className="flex min-w-0 items-baseline gap-1.5 text-[13px] leading-[18px]">
                      <span className="truncate font-medium text-ink" title={name}>{name}</span>
                      {person.role && <span data-person-title className="min-w-0 shrink-[2] truncate text-ink-tertiary" title={person.role}>· {person.role}</span>}
                    </p>
                  )}
                  <p className="truncate text-[12px] leading-4 text-ink-tertiary" title={person.email}>{outside ? t("team.people.outside") : person.email}</p>
                </div>
                {lead && <span data-person-lead-label className="shrink-0 text-[12px] leading-4 text-ink-secondary">{t("team.people.lead")}</span>}
                {invited && <span data-person-invited-label className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{t("team.people.invited")}</span>}
                <SidebarPopoverMenu
                  ariaLabel={t("team.people.actionsFor", { name })}
                  align="end"
                  triggerClassName="shrink-0 rounded-lg"
                  triggerTitle={t("team.people.actionsFor", { name })}
                  items={[
                    { key: "lead", label: t(lead ? "team.people.removeLead" : "team.people.makeLead"), onSelect: () => change((now) => withChange(now, key, { lead: !lead })) },
                    { key: "title", label: t("team.people.setTitle"), onSelect: () => editTitle({ key, title: person.role ?? "" }) },
                    { key: "remove", label: t("team.people.removeFrom", { name: section }), separatorBefore: true, onSelect: () => change((now) => withoutPerson(now, key)) },
                  ]}
                  renderTrigger={({ open: shown }) => (
                    <span data-person-menu className={cn("flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink", shown && "bg-ink/[0.06] text-ink")}>
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </span>
                  )}
                />
              </li>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
