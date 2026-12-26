import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { randomUuid } from "@/lib/random-uuid";
import { api, ApiError } from "@/state/api";
import { DIRECT_PATH, useDirectUpdates } from "@/state/direct-chats";
import { useStoreSelector } from "@/state/store-select";
import type { DirectPage } from "../../../shared/direct-messages";

/** What a person is writing to a teammate. `unknown`: it was refused because that teammate has never been here. */
export type DirectDraft = { text: string; nonce: string; sending?: boolean; failed?: boolean; unknown?: boolean };

const post = (body: object) => api(DIRECT_PATH, { method: "POST", body: JSON.stringify(body) });

/** One conversation with a teammate: its messages as they come, read once they are on screen at the foot, and the line
 * being written, which its owner keeps while the person looks elsewhere. */
export function useDirectThread(peer: string, draft: DirectDraft | undefined, update: (next?: DirectDraft) => void) {
  const url = DIRECT_PATH + "?peer=" + encodeURIComponent(peer);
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
  useDirectUpdates(load);
  useEffect(() => {
    window.addEventListener("online", load);
    return () => window.removeEventListener("online", load);
  }, [load]);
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
  // Under the Skills window the conversation is not on screen: what comes in there is read once the window is closed.
  const covered = useStoreSelector((state) => Boolean(state.skillsFinder));
  const acknowledge = () => {
    const last = page?.messages.at(-1);
    if (covered || !last || !pinned.current || document.hidden || last.id <= read.current || !page?.messages.some(m => !m.mine)) return;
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
  useEffect(() => { acknowledge(); }, [covered]);
  const scrolled = () => {
    const el = log.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 36;
    acknowledge();
  };
  const write = (text: string) => update({ text, nonce: randomUuid() });
  const send = async () => {
    if (!draft?.text.trim() || draft.sending) return;
    update({ ...draft, failed: false, unknown: false, sending: true });
    try {
      await post({ peer, text: draft.text, nonce: draft.nonce });
      update();
      pinned.current = true;
      if (field.current) void load();
    } catch (error) { update({ ...draft, sending: false, failed: true, unknown: error instanceof ApiError && error.status === 404 }); }
    field.current?.focus();
  };
  return { field, log, pinned, page, failed, older, load, earlier, scrolled, write, send };
}
