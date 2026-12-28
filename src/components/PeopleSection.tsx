// Security: the invite link is convenience, not a second door; the one-time code still goes to the address itself.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Link2, Loader2, MoreHorizontal, Plus, RefreshCw, UserMinus, UserRoundCog, Users, X } from "lucide-react";
import { api } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useCopyFeedback } from "@/lib/copy-text";
import { formatUsd, hasFiniteCost } from "@/lib/usage";
import { LICENCE_CHANGED } from "../lib/licence-state";
import { readMembership, type Membership } from "../lib/membership";
import type { SessionState } from "../lib/session";
import { readSharedSessionState } from "../lib/shared-session";
import { canPairDevices } from "./ServerPairingCard";
import { normalizeAccessEntry, withEntry, withoutEntry, type SignInLists } from "./SignInAccessCard";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";
import { Card, SETTINGS_INPUT, SettingsGroup, SIMPLE_CARD } from "./SettingsPrimitives";
import { Select } from "./Select";
import { serverFetch } from "@/lib/relay-server";

export type Role = "admin" | "member";


export interface Person {
  entry: string;
  role: Role;
  isDomain: boolean;
  lastSeenAt: number | null;
  devices: number;
  turns: number;
  costUsd: number | null;
  estimated?: boolean;
}

export function inviteLink(base: string, entry: string): string {
  const origin = base.replace(/\/+$/, "");
  return entry.startsWith("@") ? `${origin}/pair` : `${origin}/pair?email=${encodeURIComponent(entry)}`;
}

export function mergePeople(
  lists: SignInLists,
  sessions: Array<{ email?: string; lastSeenAt: number }>,
  usage: Array<{ key: string; turns: number; costUsd: number | null; estimatedUsd?: number | null }>,
): Person[] {
  const people: Person[] = [];
  const seen = new Set<string>();
  const add = (entry: string, role: Role) => {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const devices = sessions.filter((session) => session.email?.toLowerCase() === key);
    const month = usage.find((group) => group.key === `user:${key}`);
    people.push({
      entry: key,
      role,
      isDomain: key.startsWith("@"),
      lastSeenAt: devices.length ? Math.max(...devices.map((session) => session.lastSeenAt)) : null,
      devices: devices.length,
      turns: month?.turns ?? 0,
      costUsd: month?.costUsd ?? null,
      ...(hasFiniteCost(month?.estimatedUsd) && month.estimatedUsd > 0 ? { estimated: true } : {}),
    });
  };
  for (const entry of lists.admins) add(entry, "admin");
  for (const entry of lists.members) add(entry, "member");
  return people;
}

export function peopleFromSessions(
  sessions: Array<{ email?: string; lastSeenAt: number; scopes?: string[] }>,
  usage: Array<{ key: string; turns: number; costUsd: number | null }>,
): Person[] {
  const byEmail = new Map<string, Array<{ lastSeenAt: number; scopes?: string[] }>>();
  for (const session of sessions) {
    const email = session.email?.trim().toLowerCase();
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), session]);
  }
  return [...byEmail.entries()].map(([entry, devices]) => {
    const month = usage.find((group) => group.key === `user:${entry}`);
    return {
      entry,
      role: devices.some((device) => device.scopes?.includes("admin")) ? "admin" : "member",
      isDomain: false,
      lastSeenAt: Math.max(...devices.map((device) => device.lastSeenAt)),
      devices: devices.length,
      turns: month?.turns ?? 0,
      costUsd: month?.costUsd ?? null,
    } satisfies Person;
  }).sort((a, b) => (a.role === b.role ? a.entry.localeCompare(b.entry) : a.role === "admin" ? -1 : 1));
}

export function lastSeenLabel(lastSeenAt: number | null, now = Date.now()): string {
  if (lastSeenAt === null) return t("people.never");
  if (now - lastSeenAt < 24 * 60 * 60_000) return t("people.today");
  return new Date(lastSeenAt).toISOString().slice(0, 10);
}

export function PeopleTable({ people, busy, onRole, onRemove, onLink, readOnly = false }: {
  people: Person[];
  busy: boolean;
  onRole: (person: Person, role: Role) => void;
  onRemove: (person: Person) => void;
  onLink: (person: Person) => void;
  readOnly?: boolean;
}) {
  if (people.length === 0) return <p className="text-[13px] text-ink-secondary">{t(readOnly ? "people.portal.empty" : "people.empty")}</p>;
  const columns = "col-span-full grid grid-cols-subgrid items-center";
  return (
    <div className="@container/people min-w-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 @min-[480px]/people:grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] @min-[480px]/people:gap-x-3">
        <div className={cn(columns, "hidden pb-2 text-[12px] font-medium text-ink-secondary @min-[480px]/people:grid")}>
          <span>{t("people.colPerson")}</span>
          <span className="text-end">{t("people.colRole")}</span>
          <span className="text-end">{t("people.colLastSeen")}</span>
          <span className="text-end">{t("people.colMonth")}</span>
        </div>
        {people.map((person) => {
          const admin = person.role === "admin";
          const name = person.isDomain ? t("people.everyoneAt", { domain: person.entry.slice(1) }) : person.entry;
          const split = person.isDomain ? -1 : name.indexOf("@");
          const role = (
            <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium leading-4", admin ? "bg-accent/10 text-accent-text" : "bg-control text-ink-secondary")}>
              {t(admin ? "people.roleAdmin" : "people.roleMember")}
            </span>
          );
          const lastSeen = person.isDomain ? "—" : lastSeenLabel(person.lastSeenAt);
          const cost = hasFiniteCost(person.costUsd) ? `${person.estimated ? "~" : ""}${formatUsd(person.costUsd)}` : "—";
          return (
            <div key={person.entry} role="group" aria-label={name}
              className={cn(columns, "gap-y-1 border-(--settings-edge) py-2 text-[13px] leading-[18px] last:pb-0 [&:nth-child(n+3)]:border-t-[0.5px] @min-[480px]/people:border-t-[0.5px]")}>
              <div className="min-w-0">
                <bdi className="block font-medium text-ink [overflow-wrap:anywhere]">
                  {split > 0 ? <>{name.slice(0, split)}<wbr />{name.slice(split)}</> : name}
                </bdi>
                {person.devices > 0 && <span className="block text-[12px] text-ink-secondary">{t("people.devices", { count: String(person.devices) })}</span>}
              </div>
              <span className="hidden justify-self-end @min-[480px]/people:block">{role}</span>
              <div className="col-span-full row-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] tabular-nums text-ink-secondary @min-[480px]/people:contents">
                <span className="@min-[480px]/people:hidden">{role}</span>
                <span className="text-end"><span className="@min-[480px]/people:hidden">{t("people.colLastSeen")}: </span>{lastSeen}</span>
                <span className="text-end" title={t("people.turns", { turns: String(person.turns) })}>
                  <span className="@min-[480px]/people:hidden">{t("people.colMonth")}: </span>{cost}
                </span>
              </div>
              {!readOnly && (
                <SidebarPopoverMenu align="end" ariaLabel={`${t("chat.more")} · ${name}`} triggerTitle={t("chat.more")}
                  triggerClassName="ui-icon-button ui-button-ghost size-8 rounded-lg text-ink-secondary hover:text-ink aria-expanded:bg-menu-active"
                  renderTrigger={() => <MoreHorizontal size={16} aria-hidden="true" />}
                  items={[
                    { key: "link", label: t("people.link"), icon: <Link2 />, disabled: busy, onSelect: () => onLink(person) },
                    { key: "role", label: t(admin ? "people.makeMember" : "people.makeAdmin"), icon: <UserRoundCog />, disabled: busy, onSelect: () => onRole(person, admin ? "member" : "admin") },
                    { key: "remove", label: t("people.remove"), icon: <UserMinus className="text-danger" />, separatorBefore: true, disabled: busy, onSelect: () => onRemove(person) },
                  ]} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function CopyLink({ link }: { link: string }) {
  const { state, copy } = useCopyFeedback(link);
  return (
    <div className="mt-3 rounded-lg border border-hairline/40 bg-inset p-3 text-[13px]">
      <div className="mb-1 text-ink-secondary">{t("people.link")}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all text-ink">{link}</code>
        <button type="button" onClick={copy} className="flex touch:min-h-10 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">
          {state === "copied" ? <Check size={13} className="text-success" /> : state === "failed" ? <X size={13} className="text-danger" /> : <Copy size={13} />}
          {t(state === "copied" ? "people.copied" : state === "failed" ? "common.copyFailed" : "people.copy")}
        </button>
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{t("people.linkHint")}</p>
    </div>
  );
}

export function PortalPeople({ peopleUrl, people }: { peopleUrl: string | null; people: Person[] }) {
  const noop = () => {};
  return (
    <Card title={t("settings.people.members")} subtitle={t("people.portal.subtitle")}>
      <div data-people-portal className="flex flex-col gap-3 text-[13px] leading-relaxed text-ink-secondary">
        <p>{t("people.portal.managed")}</p>
        {peopleUrl && (
          <a
            href={peopleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex w-fit items-center gap-2 rounded-lg bg-control px-3 py-2 font-medium text-ink hover:bg-control/70"
          >
            {t("people.portal.open")} <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </div>
      <div className="min-w-0">
        <PeopleTable people={people} busy={false} readOnly onRole={noop} onRemove={noop} onLink={noop} />
      </div>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-secondary">{t("people.portal.note")}</p>
    </Card>
  );
}

export function PeopleSection({ simple = false, startOpen = false }: { simple?: boolean; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [tried, setTried] = useState(false);
  const [session, setSession] = useState<SessionState | null>(null);
  const [membership, setMembership] = useState<Membership | null>(null);
  const [lists, setLists] = useState<SignInLists | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [base, setBase] = useState<string>(typeof window !== "undefined" ? window.location.origin : "");
  const [emailOffered, setEmailOffered] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [role, setRole] = useState<Role>("member");
  const linkRef = useRef<HTMLDivElement>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [config, sessions, usage, domain, environment] = await Promise.all([
        api("/api/config"),
        api("/api/auth/sessions").catch(() => ({ sessions: [] })),
        api("/api/usage?groupBy=user").catch(() => ({ groups: [] })),
        api("/api/settings/custom-domain").catch(() => null),
        serverFetch("/.well-known/openmausbot/environment").then((res) => (res.ok ? res.json() : null)).catch(() => null),
      ]);
      const current: SignInLists = {
        admins: Array.isArray(config?.signIn?.admins) ? config.signIn.admins : [],
        members: Array.isArray(config?.signIn?.members) ? config.signIn.members : [],
      };
      const authority = readMembership(config);
      setMembership(authority);
      setLists(current);
      const signedIn = Array.isArray(sessions?.sessions) ? sessions.sessions : [];
      const spent = Array.isArray(usage?.groups) ? usage.groups : [];
      setPeople(authority.authority === "portal" ? peopleFromSessions(signedIn, spent) : mergePeople(current, signedIn, spent));
      if (typeof domain?.publicUrl === "string" && domain.publicUrl) setBase(domain.publicUrl);
      setEmailOffered(environment?.capabilities?.emailSignIn === true ? true : environment ? false : null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void readSharedSessionState().then((state) => {
      setSession(state);
      if (canPairDevices(state)) void load();
    });
  }, [load]);

  /** True once saved; a refusal (a seat limit, a list the environment pins) shows its sentence instead. */
  const save = async (next: SignInLists): Promise<boolean> => {
    setLink(null);
    setBusy(true);
    setError(null);
    try {
      await api("/api/config", { method: "PUT", body: JSON.stringify({ signIn: next }) });
      window.dispatchEvent(new Event(LICENCE_CHANGED));
      await load();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (link) linkRef.current?.scrollIntoView({ block: "nearest" });
  }, [link]);

  const showLink = (entry: string) => {
    const next = inviteLink(base, entry);
    if (next === link) linkRef.current?.scrollIntoView({ block: "nearest" });
    else setLink(next);
  };

  const invite = async () => {
    setTried(true);
    if (!lists || busy || loading) return;
    const entry = normalizeAccessEntry(draft);
    if (!entry) {
      setError(t("remote.signInAccess.invalid"));
      return;
    }
    if (!(await save(withEntry(lists, entry, role)))) return;
    setDraft("");
    setLink(inviteLink(base, entry));
  };

  if (!canPairDevices(session)) return null;
  const portal = membership?.authority === "portal" ? <PortalPeople peopleUrl={membership.peopleUrl} people={people} /> : null;
  const invitation = (
    <div className="flex min-w-0 flex-col gap-3">
      {emailOffered === false && (!simple || tried) && <p className="rounded-lg border border-warning/25 bg-warning/5 px-3 py-2 text-[13px] text-ink-secondary">{t(membership?.pairingCodes === false ? "people.portalSignIn" : "people.notHosted")}</p>}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void invite(); }}>
        <label className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1 text-[12px] leading-4 text-ink-secondary">
          {t("people.inviteEmail")}
          <input
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setLink(null); }}
            placeholder={t("common.emailPlaceholder")}
            aria-label={t("people.inviteEmail")}
            disabled={busy}
            autoCapitalize="none"
            spellCheck={false}
            dir="auto"
            className={cn(SETTINGS_INPUT, "h-7 touch:min-h-10 min-w-0 w-full disabled:opacity-50")}
          />
        </label>
        <label className="flex min-w-0 flex-[1_1_9rem] flex-col gap-1 [&>[data-settings-select]]:min-w-0 [&>[data-settings-select]]:max-w-none text-[12px] leading-4 text-ink-secondary">
          {t("people.colRole")}
          <Select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label={t("people.colRole")} disabled={busy}>
            <option value="member">{t("people.roleMember")}</option>
            <option value="admin">{t("people.roleAdmin")}</option>
          </Select>
        </label>
        <button type="submit" disabled={busy || loading || !lists || !draft.trim()} className="ui-button ui-button-primary ms-auto shrink-0">
          {busy ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" /> : <Plus size={16} />}{t("people.invite")}
        </button>
      </form>
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t("people.inviteHint")}</p>
      {link && <div ref={linkRef} role="status"><CopyLink key={link} link={link} /></div>}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </div>
  );
  const refresh = (
    <button type="button" onClick={() => void load()} disabled={loading || busy} aria-label={t("people.refresh")} title={t("people.refresh")} className="ui-icon-button size-7 shrink-0 rounded-md text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"><RefreshCw size={16} className={cn(loading && "animate-spin motion-reduce:animate-none")} /></button>
  );
  const members = (
    <div aria-busy={loading}>
      {!lists && error ? null : loading && !lists ? <p role="status" className="text-[13px] text-ink-secondary">{t("sidebar.people.loading")}</p> : (
        <PeopleTable
          people={people}
          busy={busy || loading}
          onRole={(person, next) => { if (lists) void save(withEntry(lists, person.entry, next)); }}
          onRemove={(person) => { if (lists) void save(withoutEntry(lists, person.entry)); }}
          onLink={(person) => showLink(person.entry)}
        />
      )}
    </div>
  );
  if (simple) {
    return (
      <div data-people-summary="">
        {/* Drawn like the name row above it, a round mark then two lines, so the Account card has one text edge. */}
        <div role="group" aria-label={t("people.title")} className="flex min-w-0 items-center gap-3 px-4 py-[13px]">
          <span aria-hidden="true" className="flex size-11 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-secondary"><Users size={20} /></span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] leading-5 text-ink">{t("people.title")}</div>
            <div className="text-[13px] leading-[18px] text-ink-secondary">{t("settings.simple.people")}</div>
          </div>
          <button type="button" aria-expanded={open} className="ui-button shrink-0" onClick={() => setOpen(!open)}>
            {open ? t("common.done") : t("settings.simple.people.invite")}
          </button>
        </div>
        {open && <div className="px-3.5 pb-3.5 pt-1">{portal ?? <>{invitation}<div className="flex justify-end">{refresh}</div>{members}</>}</div>}
      </div>
    );
  }
  return portal ?? (
    <div className="flex min-w-0 flex-col gap-6">
      <SettingsGroup label={t("settings.simple.people.invite")}>
        <div className={cn(SIMPLE_CARD, "p-4")}>{invitation}</div>
      </SettingsGroup>
      <SettingsGroup label={t("settings.people.members")} actions={refresh} footnote={t("people.note")}>
        <div className={cn(SIMPLE_CARD, "p-4")}>{members}</div>
      </SettingsGroup>
    </div>
  );
}
