import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/state/api";
import { pointFrame, type PointBot, type PointLine, type PointReply, type PointThread } from "@/lib/point-chat";
import { forgetLiveTurns, noteRuntimeTurn, sendStop } from "@/lib/stop-turn";

export const IDLE: PointReply = { state: "idle", streaming: "" };
type Talk = { lines: PointLine[]; reply: PointReply };
type Row = { id: string; role: string; kind: string; text?: string; at?: number };

export function usePointConversation() {
  const [talk, setTalk] = useState<Talk>({ lines: [], reply: IDLE });
  const [disconnected, setDisconnected] = useState(false);
  const [readVersion, setReadVersion] = useState(0);
  const [stopError, setStopError] = useState(false);
  const active = useRef<{ thread: PointThread; source: EventSource; ready: Promise<void>; since: number; revision: number; finishReady: () => void; reading: boolean; readAgain?: boolean } | null>(null);
  const recover = useCallback(async function refresh() {
    const live = active.current;
    if (!live) return;
    if (live.reading) { live.readAgain = true; return; }
    live.reading = true;
    const revision = live.revision;
    try {
      const [page, status] = await Promise.all([
        api<{ messages: Row[] }>(`/api/threads/${encodeURIComponent(live.thread.threadId)}/messages?limit=100`, { timeoutMs: 8_000 }),
        api<{ bot: PointBot }>(`/api/bots/${encodeURIComponent(live.thread.botId)}?messages=0`, { timeoutMs: 8_000 }),
      ]);
      if (active.current !== live || live.revision !== revision) return;
      const task = status.bot?.tasks?.find(each => each.threadId === live.thread.threadId);
      if (!task || !Array.isArray(page.messages)) throw new Error("missing conversation");
      const reply: PointReply = { state: task.activity === "waiting-on-you" ? "needs-you" : task.busy ? "working" : "idle", streaming: "" };
      setTalk(now => {
        const lines = [...now.lines];
        for (const row of page.messages) {
          if (row.role !== "bot" || row.kind !== "text" || !row.text || (row.at ?? 0) < live.since) continue;
          const line: PointLine = { id: row.id, role: "bot", text: row.text };
          const at = lines.findIndex(each => each.id === row.id);
          if (at < 0) lines.push(line); else lines[at] = line;
        }
        return { lines, reply };
      });
      setDisconnected(false);
    } catch {
      if (active.current === live) setDisconnected(true);
    } finally {
      live.reading = false;
      if (active.current === live) {
        setReadVersion(value => value + 1);
        if (live.readAgain) { live.readAgain = false; void refresh(); }
      }
    }
  }, []);
  const close = useCallback(() => {
    const live = active.current;
    active.current = null;
    live?.source.close();
    live?.finishReady();
    setDisconnected(false);
    setStopError(false);
  }, []);
  const listen = useCallback((thread: PointThread): Promise<void> => {
    if (active.current?.thread.threadId === thread.threadId) return active.current.ready;
    close();
    const source = new EventSource("/api/events?screens=off");
    let finishReady = () => {};
    const ready = new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 3_000);
      finishReady = () => { clearTimeout(timer); resolve(); };
      source.addEventListener("open", finishReady);
    });
    const live = { thread, source, ready, finishReady, since: Date.now(), revision: 0, reading: false };
    active.current = live;
    source.onerror = () => { if (active.current === live) { setDisconnected(true); void recover(); } };
    source.onmessage = event => {
      if (active.current !== live) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!frame || typeof frame !== "object") return;
      if (frame.kind === "hello") {
        if (!frame.resumed) { forgetLiveTurns(); void recover(); }
        return;
      }
      if (frame.threadId !== thread.threadId && frame.event?.threadId !== thread.threadId) return;
      live.revision += 1;
      if (frame.kind === "runtime") noteRuntimeTurn(frame.event);
      setTalk(now => {
        const next = pointFrame(now.lines, now.reply, frame, thread.threadId);
        return next.lines === now.lines && next.reply === now.reply ? now : next;
      });
    };
    return ready;
  }, [close, recover]);
  useEffect(() => close, [close]);
  useEffect(() => {
    if (!active.current || (talk.reply.state !== "working" && !disconnected)) return;
    const timer = setTimeout(() => void recover(), 5_000);
    return () => clearTimeout(timer);
  }, [talk, disconnected, recover, readVersion]);
  const stop = useCallback(() => {
    const thread = active.current?.thread;
    if (!thread) return;
    setStopError(false);
    sendStop(async (path, init) => { const answer = await api(path, init); void recover(); return answer; }, { type: "interrupt", ...thread }, () => setStopError(true));
  }, [recover]);
  return { talk, setTalk, listen, close, recover, disconnected, stop, stopError };
}
