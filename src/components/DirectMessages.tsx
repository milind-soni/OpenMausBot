import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeInbox, openInboxWork } from "@/state/inbox";
import { Share, ArrowLeft, ArrowUp, AtSign, Lock, MessageCircle, Search, UserPlus, X } from "lucide-react";
import type { DirectChat, DirectMessage, DirectPage } from "../../shared/direct-messages";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { WindowDragStrip } from "./DesktopCapabilities";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { randomUuid } from "@/lib/random-uuid";
import { imeComposing, sendsMessage, useSendKey } from "@/lib/send-key";
import { api } from "@/state/api";
import { useTeamPeople, type TeamPerson } from "@/state/team-people";
import { PersonFace } from "./TeamOwner";
import { HereDot } from "./TeamPresence";

const path = "/api/team/direct";
const post = (body: object) => api(path, { method: "POST", body: JSON.stringify(body) });
const time = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const icon = "ui-icon-button size-9 shrink-0 hover:bg-raised max-md:size-11";
type Draft = { text: string; nonce: string; sending?: boolean; failed?: boolean };

function useUpdates(refresh: () => void) {
  useEffect(() => {
    const load = () => { if (!document.hidden) refresh(); };
    const stop = listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "team.direct" || frame.kind === "hello" || frame.kind === "team.people") load(); },
      onMissedFrames: load,
    });
    load();
    document.addEventListener("visibilitychange", load);
    window.addEventListener("focus", load);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener("focus", load);
    };
  }, [refresh]);
}

function DirectThread({ person, draft, update, share }: {
  share: (text: string) => void;
  person: TeamPerson;
  draft?: Draft;
  update: (next?: Draft) => void;
}) {
  const sendKey = useSendKey();
  const peer = person.email;
  const url = path + "?peer=" + encodeURIComponent(peer);
  const field = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<DirectPage>();
  const [failed, setFailed] = useState(false);
  const [older, setOlder] = useState(false);
  const version = useRef(0);
  const read = useRef(0);
  const pinned = useRef(true);
  const restore = useRef<number | null>(null);
  const load = useCallback(async () => {
    const request = ++version.current;
    try {
      const next = await api<DirectPage>(url, { background: true });
      if (request !== version.current) return;
      setFailed(false);
      setPage(prev => {
        if (!prev || !next.earlier || !next.messages.length) return next;
        const first = next.messages[0]!.id;
        const overlap = prev.messages.some(message => message.id === first);
        return overlap ? { earlier: prev.earlier, messages: [...prev.messages.filter(message => message.id < first), ...next.messages] } : next;
      });
    } catch {
      if (request === version.current) setFailed(true);
    }
  }, [url]);
  useUpdates(load);
  useEffect(() => { field.current?.focus(); return () => { version.current++; }; }, []);
  useLayoutEffect(() => {
    const input = field.current;
    if (input) {
      input.style.height = "auto";
      input.style.height = input.scrollHeight + "px";
    }
  }, [draft?.text]);
  const earlier = async () => {
    if (!page || older) return;
    setOlder(true);
    try {
      const more = await api<DirectPage>(url + "&before=" + page.messages[0]!.id);
      if (log.current) restore.current = log.current.scrollHeight - log.current.scrollTop;
      setPage(current => current && ({ earlier: more.earlier, messages: [...more.messages, ...current.messages] }));
      setFailed(false);
    } catch { setFailed(true); }
    finally { setOlder(false); }
  };
  const acknowledge = () => {
    const last = page?.messages.at(-1);
    if (!last || !pinned.current || document.hidden || last.id <= read.current || !page?.messages.some(m => !m.mine)) return;
    read.current = last.id;
    void post({ peer, through: last.id }).catch(() => { read.current = 0; });
  };
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !page) return;
    if (restore.current !== null) {
      el.scrollTop = el.scrollHeight - restore.current;
      restore.current = null;
    } else if (pinned.current) el.scrollTop = el.scrollHeight;
    acknowledge();
  }, [page]);
  const send = async () => {
    if (!draft?.text.trim() || draft.sending) return;
    update({ ...draft, failed: false, sending: true });
    try {
      await post({ peer, text: draft.text, nonce: draft.nonce });
      update();
      pinned.current = true;
      if (field.current) void load();
    } catch { update({ ...draft, sending: false, failed: true }); }
    field.current?.focus();
  };
  return <div className="mx-auto flex min-h-0 w-full max-w-[768px] flex-1 flex-col">
    <div ref={log} role="log" aria-label={person.name} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4" onScroll={e => {
      const el = e.currentTarget;
      pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 36;
      acknowledge();
    }}>
      {page?.earlier && <button type="button" onClick={earlier} disabled={older} className="mx-auto block rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised">{t(older ? "direct.loading" : "direct.earlier")}</button>}
      {!page && !failed && <p role="status" className="text-center text-[13px] text-ink-secondary">{t("direct.loading")}</p>}
      {page && !page.messages.length && <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
        <PersonFace person={person} size={48} />
        <p className="text-[15px] font-medium">{person.name}</p>
        <p className="max-w-full truncate text-[13px] text-ink-secondary">{peer}</p>
      </div>}
      {page?.messages.map((message: DirectMessage, i) => {
        const prev = page.messages[i - 1];
        const grouped = prev && prev.mine === message.mine && message.at - prev.at < 300000;
        return <div key={message.id} className={cn("flex flex-col", message.mine ? "items-end" : "items-start", grouped ? "mt-1" : "mt-4")}>
          {!grouped && <div className="mb-1 max-w-full truncate px-1 text-[12px] text-ink-secondary">
            {message.mine ? t("direct.you") : person.name} · {time(message.at)}
          </div>}
          <div className={cn("group flex w-full items-center gap-1", message.mine && "flex-row-reverse")}>
          <p dir="auto" title={time(message.at)} className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-[15px] leading-[22px] [overflow-wrap:anywhere]", message.mine ? "bg-accent/15" : "bg-raised")}>{message.text}</p>
          <button type="button" title={t("home.share")} aria-label={t("home.share")} className={cn(icon, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch:opacity-100 max-md:opacity-100")} onClick={() => share(message.text)}><Share size={15} /></button>
          </div>
        </div>;
      })}
    </div>
    {failed && <div role="alert" className="flex items-center justify-center gap-2 text-[13px] text-ink-secondary">{t("direct.failed")}
      <button type="button" className="rounded-lg p-2 text-ink hover:bg-raised" onClick={() => void load()}>{t("sidebar.people.retry")}</button>
    </div>}
    {draft?.failed && <p role="alert" className="px-4 text-[13px] text-danger">{t("direct.unsent")}</p>}
    <form onSubmit={e => { e.preventDefault(); void send(); }} className="mx-3 mb-4 mt-2 flex items-end gap-2 rounded-3xl border border-hairline bg-composer p-1.5 focus-within:border-focus">
      <textarea ref={field} rows={1} maxLength={8000} readOnly={draft?.sending} value={draft?.text ?? ""}
        aria-label={t("direct.start", { name: person.name })} placeholder={t("direct.start", { name: person.name })}
        className="max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-[15px] leading-[22px] outline-none"
        onChange={e => update({ text: e.target.value, nonce: randomUuid() })}
        onKeyDown={e => {
          if (sendsMessage(e.nativeEvent, sendKey) && !window.matchMedia("(pointer: coarse)").matches) {
            e.preventDefault();
            void send();
          }
        }} />
      <button type="submit" disabled={draft?.sending || !draft?.text.trim()} aria-label={t(draft?.sending ? "direct.sending" : "chat.send")}
        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink disabled:opacity-40 max-md:size-11"><ArrowUp size={18} /></button>
    </form>
  </div>;
}

function useConversations(people: TeamPerson[], query = "") {
  const [chats, setChats] = useState<DirectChat[]>([]);
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const load = useCallback(async () => {
    const id = ++version.current;
    try {
      const result = await api<{ chats: DirectChat[] }>(path, { background: true });
      if (id === version.current) { setChats(result.chats); setFailed(false); }
    } catch { if (id === version.current) setFailed(true); }
  }, []);
  useUpdates(load);
  const index = new Map(chats.map(chat => [chat.email, chat]));
  const unread = chats.some(chat => chat.unread);
  const filter = query.trim().toLowerCase();
  const matches = people.filter(p => !p.you && (p.name + " " + p.email).toLowerCase().includes(filter))
    .sort((a, b) => (index.get(b.email)?.at ?? 0) - (index.get(a.email)?.at ?? 0));
  return { index, matches, unread, failed, load };
}

export function DirectList({ people, compact, teamSide, invite, onOpened, mention }: {
  people: TeamPerson[]; compact: boolean; teamSide: boolean; invite: string | null;
  onOpened?: () => void; mention: (person: TeamPerson) => void;
}) {
  const { matches, index, unread, failed, load } = useConversations(people);
  const dispatch = useStoreDispatch();
  const active = useStoreSelector(s => s.activeView === "direct");
  const inChat = useStoreSelector(s => s.activeView === "chat");
  const selected = useStoreSelector(s => s.directPeer);
  if (!teamSide && !unread && !active) return null;
  const open = (peer?: string) => {
    closeInbox();
    dispatch({ type: "showDirect", peer });
    onOpened?.();
  };
  const visible = matches.slice(0, 3);
  const current = matches.find(person => person.email === selected);
  if (active && current && !visible.includes(current)) visible[2] = current;
  const label = unread ? [t("direct.title"), t("direct.new")].join(" · ") : t("direct.title");
  return <section data-sidebar-people aria-label={t("direct.title")} className={cn("mb-2", !compact && "px-3")}>
    <div className={cn("flex items-center", compact && "flex-col")}>
      <button type="button" onClick={() => open()} title={label} aria-label={label} data-direct-open
        aria-current={active && !selected ? "page" : undefined}
        className={cn("flex min-h-9 min-w-0 items-center gap-2 rounded-lg text-[13px] font-medium text-ink-secondary hover:bg-raised hover:text-ink max-md:min-h-11",
          compact ? "size-10 justify-center" : "flex-1 px-2", active && !selected && "bg-raised text-ink")}>
        <span className="relative"><MessageCircle aria-hidden="true" size={16} />
          {unread && <span data-direct-unread aria-label={t("direct.new")} role="img" className="absolute -end-1 -top-1 size-2 rounded-full bg-accent" />}
        </span>
        {!compact && <span className="truncate">{t("direct.title")}</span>}
      </button>
      {teamSide && invite && <a href={invite} target="_blank" rel="noreferrer" data-people-invite aria-label={t("sidebar.invitePeople")} title={t("sidebar.invitePeople")} className={icon + " text-ink-secondary"}><UserPlus size={16} /></a>}
    </div>
    {!compact && (teamSide || active) && visible.map(person => {
      const here = person.here === true;
      const fresh = index.get(person.email)?.unread;
      const name = person.name.trim() || person.email;
      const chosen = active && selected === person.email;
      return <div key={person.email} className={cn("group flex items-center rounded-xl hover:bg-raised", chosen && "bg-ink/[0.07]")}>
        <button type="button" onClick={() => open(person.email)} aria-current={chosen ? "page" : undefined} data-person={person.email}
          title={person.email} aria-label={t(here ? "sidebar.people.mentionHere" : "sidebar.people.mention", { name })}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 text-start text-[14px] max-md:min-h-11">
          <span className="relative inline-flex" data-person-here={here || undefined}><PersonFace person={person} size={24} />{here && <HereDot size={24} />}</span>
          <span className={cn("truncate", fresh && "font-semibold")}>{name}</span>
          {fresh && <span className="ms-auto size-2 shrink-0 rounded-full bg-accent" role="img" aria-label={t("direct.new")} />}
        </button>
        {inChat && <button type="button" className={icon + " text-ink-secondary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch:opacity-100"}
          aria-label={t("direct.mentionName", { name })} title={t("direct.mention")} onClick={() => mention(person)}><AtSign size={15} /></button>}
      </div>;
    })}
    {!compact && (teamSide || active) && matches.length > visible.length && <button type="button"
      onClick={() => open()} className="min-h-9 rounded-lg px-3 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink max-md:min-h-11">{t("direct.all")}</button>}
    {!compact && failed && <button className="px-2 py-1 text-[13px] text-ink-secondary hover:underline" onClick={load}>{t("direct.failed")}</button>}
  </section>;
}

function Directory({ people, open }: { people: TeamPerson[]; open: (peer: string) => void }) {
  const [query, setQuery] = useState("");
  const { matches, index, failed, load } = useConversations(people, query);
  return <div className="mx-auto flex min-h-0 w-full max-w-[640px] flex-1 flex-col px-4 pt-3">
    <label className="flex items-center gap-2 rounded-xl bg-inset px-3 py-2.5 focus-within:ring-2 focus-within:ring-focus">
      <Search size={16} className="text-ink-secondary" />
      <input autoFocus type="search" aria-label={t("direct.search")} value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && !imeComposing(e.nativeEvent) && matches.length === 1) open(matches[0]!.email); }}
        placeholder={t("direct.search")} className="min-w-0 flex-1 bg-transparent text-[14px] outline-none" />
    </label>
    <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
      {failed && <button type="button" onClick={load} className="rounded-lg p-3 text-[13px] text-ink-secondary hover:bg-raised">{t("direct.failed")}</button>}
      {!matches.length && <p className="p-4 text-center text-[14px] text-ink-secondary">{t("direct.empty")}</p>}
      {matches.map(person => {
        const chat = index.get(person.email);
        return <button type="button" key={person.email} onClick={() => open(person.email)} data-direct-peer={person.email}
          className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-start hover:bg-raised">
          <span className="relative inline-flex"><PersonFace person={person} size={36} />{person.here && <HereDot size={36} />}</span>
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate text-[15px] font-medium", chat?.unread && "font-semibold")}>{person.name || person.email}</span>
            {person.name && <span className="block truncate text-[13px] text-ink-secondary">{person.email}</span>}
          </span>
          {chat && <span className="max-w-[36%] truncate text-[12px] text-ink-secondary">{time(chat.at)}</span>}
          {chat?.unread && <span role="img" aria-label={t("direct.new")} className="size-2 shrink-0 rounded-full bg-accent" />}
        </button>;
      })}
    </div>
  </div>;
}

function Conversations({ people, active }: { people: TeamPerson[]; active: boolean }) {
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({});
  const peer = useStoreSelector(s => s.directPeer);
  const dispatch = useStoreDispatch();
  if (!active) return null;
  const selected = people.find(p => !p.you && p.email === peer);
  const open = (email?: string) => dispatch({ type: "showDirect", peer: email });
  const back = () => selected ? open() : dispatch({ type: "showChat" });
  return <main data-direct-messages className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-app text-ink"
    onKeyDown={e => {
      if (e.key === "Escape" && !e.defaultPrevented && !imeComposing(e.nativeEvent) && !(e.target instanceof HTMLInputElement && e.target.value)) {
        e.preventDefault(); back();
      }
    }}>
    <WindowDragStrip />
    <header className="flex min-h-16 shrink-0 items-center gap-2.5 px-5 py-2 max-md:ps-14">
      {selected ? <>
        <button type="button" className={icon + " max-md:hidden"} aria-label={t("direct.title")} onClick={back}><ArrowLeft className="rtl:rotate-180" size={18} /></button>
        <PersonFace person={selected} size={32} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold" title={selected.email}>{selected.name || selected.email}</h2>
          <p className="flex items-center gap-1 text-[12px] text-ink-secondary"><Lock size={12} />{t("direct.privacy")}</p>
        </div>
      </> : <>
        <h2 className="min-w-0 flex-1 truncate text-[17px] font-semibold">{t("direct.title")}</h2>
        <button type="button" aria-label={t("common.close")} className={icon} onClick={back}><X size={18} /></button>
      </>}
    </header>
    {selected ? <DirectThread key={selected.email} person={selected} draft={drafts[selected.email]}
      update={value => setDrafts(old => ({ ...old, [selected.email]: value }))} share={text => openInboxWork({ text })} />
      : <Directory people={people} open={open} />}
  </main>;
}

export function DirectMessages({ teamId, active }: { teamId: string; active: boolean }) {
  const team = useTeamPeople();
  const dispatch = useStoreDispatch();
  useEffect(() => { if (active && team && !team.directMessages) dispatch({ type: "showChat" }); }, [team, active, dispatch]);
  if (!team?.directMessages) return active ? <main role="status" className="flex-1 p-8 text-ink-secondary">{t("direct.loading")}</main> : null;
  return <Conversations key={JSON.stringify([teamId, team.me?.email])} people={team.people} active={active} />;
}
