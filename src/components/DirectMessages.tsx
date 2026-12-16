import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openTeamHome } from "@/lib/team-home";
import { Share, ArrowLeft, ArrowUp, AtSign, Lock, MessageCircle, Search, X } from "lucide-react";
import type { DirectChat, DirectMessage, DirectPage } from "../../shared/direct-messages";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { randomUuid } from "@/lib/random-uuid";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import { api } from "@/state/api";
import type { TeamPerson } from "@/state/team-people";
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

function DirectThread({ person, draft, update, sent, share }: {
  share: (text: string) => void;
  person: TeamPerson;
  draft?: Draft;
  update: (next?: Draft) => void;
  sent: () => void;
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
      sent();
      if (field.current) void load();
    } catch { update({ ...draft, sending: false, failed: true }); }
    field.current?.focus();
  };
  return <>
    <div ref={log} role="log" aria-label={person.name} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4" onScroll={e => {
      const el = e.currentTarget;
      pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 36;
      acknowledge();
    }}>
      {page?.earlier && <button type="button" onClick={earlier} disabled={older} className="mx-auto block rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised">{t(older ? "direct.loading" : "direct.earlier")}</button>}
      {!page && !failed && <p role="status" className="text-center text-[13px] text-ink-secondary">{t("direct.loading")}</p>}
      {page && !page.messages.length && <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
        <PersonFace person={person} size={48} />
        <p className="text-[15px] font-medium">{t("direct.start", { name: person.name })}</p>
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
          <button type="button" title={t("home.share")} aria-label={t("home.share")} className={cn(icon, "opacity-0 group-hover:opacity-100 focus:opacity-100 touch:opacity-100 max-md:opacity-100")} onClick={() => share(message.text)}><Share size={15} /></button>
          </div>
        </div>;
      })}
    </div>
    {failed && <div role="alert" className="flex items-center justify-center gap-2 text-[13px] text-ink-secondary">{t("direct.failed")}
      <button type="button" className="rounded-lg p-2 text-ink hover:bg-raised" onClick={() => void load()}>{t("sidebar.people.retry")}</button>
    </div>}
    {draft?.failed && <p role="alert" className="px-4 text-[13px] text-danger">{t("direct.unsent")}</p>}
    <form onSubmit={e => { e.preventDefault(); void send(); }} className="m-3 flex items-end gap-2 rounded-2xl border border-hairline bg-inset p-1.5 focus-within:border-focus">
      <textarea ref={field} rows={2} maxLength={8000} readOnly={draft?.sending} value={draft?.text ?? ""}
        aria-label={t("direct.start", { name: person.name })} placeholder={t("direct.start", { name: person.name })}
        className="min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[15px] leading-[22px] outline-none"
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
  </>;
}

function Sheet({ close, children }: { close: () => void; children: React.ReactNode }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, close);
  return createPortal(<div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-3" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <div ref={dialog} role="dialog" aria-label={t("direct.title")} aria-modal="true" tabIndex={-1} data-direct-messages
      className="ui-modal flex h-[min(38rem,calc(100dvh-2rem))] w-full max-w-[520px] flex-col overflow-hidden text-ink outline-none">{children}</div>
  </div>, document.body);
}

export function DirectMessages({ people, compact, teamSide, mention, selection, select }: {
  people: TeamPerson[]; compact: boolean; teamSide: boolean; mention: (person: TeamPerson) => void;
  selection: string | null; select: (value: string | null) => void;
}) {
  const [chats, setChats] = useState<DirectChat[]>([]);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({});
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
  const selected = people.find(p => !p.you && p.email === selection);
  const filter = query.trim().toLowerCase();
  const matches = people.filter(p => !p.you && (p.name + " " + p.email).toLowerCase().includes(filter))
    .sort((a, b) => (index.get(b.email)?.at ?? 0) - (index.get(a.email)?.at ?? 0));
  const close = () => { select(null); setQuery(""); };
  const label = unread ? [t("direct.title"), t("direct.new")].join(" · ") : t("direct.title");
  return <>
    {(teamSide || unread) && <button type="button" onClick={() => select("")} title={label} aria-label={label} data-direct-open
      className={cn("mb-1 flex items-center gap-2.5 rounded-xl px-3 py-2 text-[14px] hover:bg-raised max-md:min-h-11", compact ? "mx-auto justify-center" : "mx-2 w-[calc(100%-1rem)]")}>
      <span className="relative"><MessageCircle aria-hidden="true" size={17} />
        {unread && <span data-direct-unread aria-label={t("direct.new")} role="img" className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-accent" />}
      </span>
      {!compact && <span className={cn("truncate", unread && "font-semibold")}>{t("direct.title")}</span>}
    </button>}
    {selection !== null && <Sheet close={close}>
      <header className="flex min-h-16 shrink-0 items-center gap-2 border-b border-hairline px-3 py-2">
        {selected ? <>
          <button type="button" className={icon} aria-label={t("direct.title")} onClick={() => select("")}><ArrowLeft className="rtl:rotate-180" size={18} /></button>
          <PersonFace person={selected} size={32} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold" title={selected.email}>{selected.name}</h2>
            <p className="flex items-center gap-1 text-[12px] text-ink-secondary"><Lock size={12} /><span className="leading-4">{t("direct.privacy")}</span></p>
          </div>
          <button type="button" className={icon} aria-label={t("direct.mention")} title={t("direct.mention")} onClick={() => { close(); mention(selected); }}><AtSign size={17} /></button>
        </> : <h2 className="min-w-0 flex-1 truncate ps-2 text-[17px] font-semibold">{t("direct.title")}</h2>}
        <button type="button" aria-label={t("common.close")} className={icon} onClick={close}><X size={18} /></button>
      </header>
      {selected ? <DirectThread share={text => { close(); openTeamHome({ text }); }} key={selected.email} person={selected} draft={drafts[selected.email]}
        update={value => setDrafts(old => ({ ...old, [selected.email]: value }))} sent={load} /> : <>
        <label className="mx-3 mt-3 flex items-center gap-2 rounded-xl bg-inset px-3 py-2 focus-within:ring-2 focus-within:ring-focus">
          <Search size={16} className="text-ink-secondary" />
          <input aria-label={t("direct.search")} value={query} onChange={e => setQuery(e.target.value)} placeholder={t("direct.search")} className="min-w-0 flex-1 bg-transparent text-[14px] outline-none" />
        </label>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {failed && <button type="button" onClick={load} className="rounded-lg p-3 text-[13px] text-ink-secondary hover:bg-raised">{t("direct.failed")}</button>}
          {!matches.length && <p className="p-4 text-center text-[14px] text-ink-secondary">{t("direct.empty")}</p>}
          {matches.map(person => {
            const chat = index.get(person.email);
            return <button type="button" key={person.email} onClick={() => select(person.email)} data-direct-peer={person.email}
              className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-start hover:bg-raised">
              <span className="relative inline-flex"><PersonFace person={person} size={36} />{person.here && <HereDot size={36} />}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-medium">{person.name}</span>
                <span className="block truncate text-[13px] text-ink-secondary">{person.email}</span>
              </span>
              {chat && <span className="truncate text-[12px] text-ink-secondary">{time(chat.at)}</span>}
              {chat?.unread && <span role="img" aria-label={t("direct.new")} className="size-2 shrink-0 rounded-full bg-accent" />}
            </button>;
          })}
        </div>
      </>}
    </Sheet>}
  </>;
}
