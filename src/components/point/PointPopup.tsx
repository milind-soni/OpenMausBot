import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ImagePlus } from "lucide-react";
import { BotAvatar } from "../Avatar";
import { slotColors } from "../composer-simple";
import { PointChips } from "./PointChips";
import { PointAddHint, PointChat, PointMenu } from "./PointChat";
import { PointField, PointPill, PointSendControls } from "./PointPill";
import { usePointVoice } from "./usePointVoice";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { useColorUserBubbles } from "@/lib/user-bubble-preference";
import { addCapture, POINT_BOT_KEY, pointBot, pointFrame, pointThreadFor, rememberPointBot, sendPoint, type PointBot, type PointCapture, type PointLine, type PointReply, type PointThread } from "@/lib/point-chat";
import { api } from "@/state/api";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";
import type { MausColor } from "@/lib/mascot";

/** The room the page keeps around what it draws, for its shadow (electron/point-panels.mjs POINT_CARD.inset). */
const INSET = 14;
const IDLE: PointReply = { state: "idle", streaming: "" };

const asBot = (bot: PointBot) => bot as unknown as Parameters<typeof BotAvatar>[0]["bot"];

/** The app's accent and whether it is dark, as this page wears its skin. */
function lookOf(): { accent: string; dark: boolean } {
  const style = getComputedStyle(document.documentElement);
  const probe = document.createElement("span");
  probe.style.color = style.getPropertyValue("--color-composer").trim() || "#fff";
  document.body.append(probe);
  const [r = 255, g = 255, b = 255] = (getComputedStyle(probe).color.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  probe.remove();
  const accent = style.getPropertyValue("--color-accent").trim();
  return { accent: /^#[0-9a-f]{6}$/i.test(accent) ? accent : "#1084fe", dark: 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 };
}

/** The pill grows with its words, from a short field to a wide one, then wraps. */
function pillWidth(words: string, chips: number): number {
  const typed = Math.min(Math.max(150 + words.length * 7.6, 200), 300);
  return chips ? Math.max(typed, 320) : typed;
}

/** How long a send waits for the live events to connect before it goes anyway. */
const STREAM_WAIT_MS = 3_000;

/** Show and tell's input and little chat (electron/point-panels.mjs): captures land as chips, Send asks the bot in its
 * own quiet Show and tell conversation, and the reply streams in. Each opening is its own exchange: closing drops
 * whatever an earlier send still brings back. */
export function PointPopup({ bridge }: { bridge: PointCardBridge }) {
  const [captures, setCaptures] = useState<PointCapture[]>([]);
  const [words, setWords] = useState("");
  const [bots, setBots] = useState<PointBot[] | null>(null);
  const [bot, setBot] = useState<PointBot | null>(null);
  const [thread, setThread] = useState<PointThread | null>(null);
  const [talk, setTalk] = useState<{ lines: PointLine[]; reply: PointReply }>({ lines: [], reply: IDLE });
  const { lines, reply } = talk;
  const [sending, setSending] = useState(false);
  const [access, setAccess] = useState({ screenRecording: true, asked: false });
  const [menu, setMenu] = useState(false);
  const [hint, setHint] = useState(false);
  const [app, setApp] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const openThread = useRef<PointThread | null>(null);
  const stream = useRef<{ source: EventSource; threadId: string; ready: Promise<void> } | null>(null);
  useEffect(() => { openThread.current = thread; }, [thread]);
  const voice = usePointVoice({ bridge, captures, setWords, setCaptures });
  const colorMine = useColorUserBubbles();
  // The chat opens with the person's own line, before the conversation is known.
  const chat = Boolean(thread) || talk.lines.length > 0;

  const loadBots = useCallback(() => {
    void api<{ bots?: PointBot[] }>("/api/bots?messages=0", { timeoutMs: 8_000 }).then((listing) => {
      const list = (listing.bots ?? []).filter((each) => !each.hidden || each.defaultBot);
      setBots(list);
      setBot((current) => (current && list.find((each) => each.id === current.id)) ?? pointBot(list));
    }, () => {});
  }, []);

  // Show and tell in the app's window names the bot a point asks: the next exchange asks it, never one already open.
  useEffect(() => {
    const heard = (event: StorageEvent) => { if (event.key === POINT_BOT_KEY && !openThread.current) setBot((current) => pointBot(bots ?? []) ?? current); };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  }, [bots]);

  const stopListening = useCallback(() => {
    stream.current?.source.close();
    stream.current = null;
  }, []);

  /** The reply streams from the app's live events, connected before the message is sent so a fast reply is seen. */
  const listen = useCallback((threadId: string): Promise<void> => {
    if (stream.current?.threadId === threadId) return stream.current.ready;
    stopListening();
    const source = new EventSource("/api/events?screens=off");
    const ready = new Promise<void>((resolve) => { source.addEventListener("open", () => resolve()); setTimeout(resolve, STREAM_WAIT_MS); });
    source.onmessage = (event) => {
      let frame: unknown;
      try { frame = JSON.parse(event.data); } catch { return; }
      setTalk((now) => pointFrame(now.lines, now.reply, frame as never, threadId));
    };
    stream.current = { source, threadId, ready };
    return ready;
  }, [stopListening]);
  useEffect(() => stopListening, [stopListening]);

  const reset = useCallback(() => {
    generation.current += 1;
    voice.stop();
    stopListening();
    setCaptures((list) => { for (const each of list) if (each.picture) URL.revokeObjectURL(each.picture.url); return []; });
    setWords("");
    setThread(null);
    setTalk({ lines: [], reply: IDLE });
    setSending(false);
    setMenu(false);
    setHint(false);
    setApp(null);
    setBot((current) => pointBot(bots ?? []) ?? current);
  }, [bots, stopListening, voice.stop]);

  useEffect(() => bridge.listen((message: PointCardMessage) => {
    if (voice.heard(message)) return;
    switch (message.kind) {
      case "capture":
        loadBots();
        setCaptures((list) => addCapture(list, { id: message.value.id, pick: message.value.pick, app: message.value.app, icon: message.value.icon }));
        setApp((current) => current ?? message.value.app);
        requestAnimationFrame(() => box.current?.querySelector<HTMLTextAreaElement>("[data-point-field]")?.focus());
        break;
      case "picture": {
        const value = message.value;
        setCaptures((list) => list.map((each) => {
          if (each.id !== value.id) return each;
          if ("bytes" in value) {
            const bytes = new Uint8Array(value.bytes);
            return { ...each, picture: { bytes, url: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })), width: value.width, height: value.height } };
          }
          if (value.error === "no-access") setAccess((now) => ({ ...now, screenRecording: false, asked: now.asked || value.asked === true }));
          return { ...each, missing: value.error };
        }));
        break;
      }
      case "access":
        setAccess(message.value);
        break;
      case "reset":
        reset();
        break;
    }
  }), [bridge, loadBots, reset, voice.heard]);

  useEffect(() => { loadBots(); }, [loadBots]);

  // The pointer wears the bot's name and the app's accent.
  useEffect(() => {
    const { accent, dark } = lookOf();
    bridge.look(accent, dark, bot?.name ?? "");
  }, [bridge, bot]);

  const busy = sending || reply.state === "working";
  useEffect(() => { bridge.mode(chat, busy); }, [bridge, chat, busy]);

  // The window is the size of what the page draws, its shadow included.
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const tell = () => bridge.size(Math.ceil(node.offsetWidth), Math.ceil(node.offsetHeight));
    tell();
    const watch = new ResizeObserver(tell);
    watch.observe(node);
    return () => watch.disconnect();
  }, [bridge]);

  const send = async () => {
    const said = words.trim();
    if (!said || !bot || sending) return;
    voice.stop();
    const mine = generation.current;
    const live = () => generation.current === mine;
    const sendId = randomUuid();
    const sent = captures;
    const lineId = `sent-${sendId}`;
    setSending(true);
    setMenu(false);
    setTalk((now) => ({ lines: [...now.lines, { id: lineId, role: "user", text: said, app: sent[0]?.app ?? app, icon: sent[0]?.icon ?? null }], reply: { state: "working", streaming: "" } }));
    setWords("");
    setCaptures([]);
    try {
      const where = thread ?? await pointThreadFor(bot, sendId);
      if (live()) await listen(where.threadId);
      if (!live()) return;
      setThread(where);
      rememberPointBot(bot.id);
      await sendPoint(where, said, sent, sendId);
      for (const each of sent) if (each.picture) URL.revokeObjectURL(each.picture.url);
    } catch {
      if (!live()) return;
      // The words and captures go back in the field to send again, so the line they made is taken back too.
      setTalk((now) => ({ lines: now.lines.filter((line) => line.id !== lineId), reply: { state: "failed", streaming: "" } }));
      setCaptures((now) => [...sent.filter((each) => !now.some((kept) => kept.id === each.id)), ...now]);
      setWords((now) => now || said);
    } finally {
      if (live()) setSending(false);
    }
  };

  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") { event.preventDefault(); if (menu) setMenu(false); else bridge.close(); }
    else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  };

  const remove = (id: number) => setCaptures((list) => list.filter((each) => {
    if (each.id === id && each.picture) URL.revokeObjectURL(each.picture.url);
    return each.id !== id;
  }));

  const chooseBot = (next: PointBot) => {
    setBot(next);
    setMenu(false);
    rememberPointBot(next.id);
    // Another bot is another conversation: what was said here stays in this one.
    if (thread && next.id !== thread.botId) { generation.current += 1; stopListening(); setThread(null); setTalk({ lines: [], reply: IDLE }); setSending(false); }
  };

  const avatar = (shown: PointBot | null, size: number) => (shown
    ? <BotAvatar bot={asBot(shown)} size={size} />
    : <span className="block rounded-full bg-ink/[0.08]" style={{ width: size, height: size }} />);
  const button = slotColors((bot?.color as MausColor | undefined) ?? undefined, false).button;
  const bubble = useMemo(() => (colorMine && bot?.color ? userBubbleStyle(bot.color as MausColor) : undefined), [colorMine, bot?.color]);
  const canSend = Boolean(words.trim() && bot && !sending);
  const chips = <>
    <PointChips captures={captures} onRemove={remove} />
    {voice.preparing !== null ? <div data-point-voice-ready="" className="px-1 text-[12px] text-ink-tertiary">{t("point.voice.preparing", { percent: voice.preparing })}</div> : null}
  </>;
  const picture = !access.screenRecording && !access.asked && captures.some((each) => each.missing === "no-access") ? (
    <div data-point-picture-ask="" className="flex items-center gap-2 rounded-[12px] bg-ink/[0.04] px-2.5 py-1.5 text-[13px] text-ink-secondary">
      <ImagePlus size={14} aria-hidden="true" />
      <span className="flex-1">{t("point.picture.ask")}</span>
      <button type="button" onClick={() => { setAccess((now) => ({ ...now, asked: true })); bridge.allowScreen(); }}
        className="rounded-full px-2 py-0.5 font-medium text-accent-text hover:bg-accent/10">{t("point.picture.allow")}</button>
    </div>
  ) : null;
  const name = bot?.name ?? "";
  const field = (placeholder: string, focus: boolean) => (
    <PointField value={words} onChange={setWords} onKeyDown={keys} autoFocus={focus} placeholder={placeholder} label={t("point.card.inputAria")} />
  );
  const controls = <PointSendControls canSend={canSend} onSend={() => void send()} button={button} listening={voice.listening} onMic={() => voice.toggle(words)} />;
  const menuView = (
    <PointMenu bots={bots ?? []} current={bot?.id ?? null} avatarOf={(each) => avatar(each, 22)} canOpen={chat}
      onPick={chooseBot} onOpenInApp={() => { if (thread) bridge.openInApp(thread.botId, thread.threadId); }} />
  );

  return (
    <div ref={box} data-point-popup="" data-mode={chat ? "chat" : "input"} className="w-max" style={{ padding: INSET, ["--point-pill-w" as string]: `${pillWidth(words, captures.length)}px` }}>
      {chat ? (
        <PointChat avatar={avatar(bot, 24)} name={name} lines={lines} reply={reply} app={lines.find((line) => line.role === "user")?.app ?? app}
          appIcon={lines.find((line) => line.role === "user")?.icon
            ? <img src={lines.find((line) => line.role === "user")!.icon!} alt="" className="size-6 shrink-0" />
            : <span aria-hidden="true" className="size-5 shrink-0 rounded-[6px] bg-ink/[0.08]" />}
          bubble={bubble} menuOpen={menu} menu={menuView} onMenu={() => setMenu((open) => !open)} onClose={() => bridge.close()}
          onDrag={(dx, dy) => bridge.drag(dx, dy)} onOpenInApp={() => { if (thread) bridge.openInApp(thread.botId, thread.threadId); }}
          chips={<>{chips}{picture}{hint ? <div className="px-1 text-[12px] text-ink-tertiary">{t("point.chat.addHint")}</div> : null}</>}
          composer={(
            <div className="flex items-end gap-2">
              <PointAddHint open={hint} onToggle={() => setHint((open) => !open)} />
              <div className="min-w-0 flex-1 py-[3px]">{field(t("composer.placeholder.bot", { name }), true)}</div>
              <span className="flex shrink-0 items-center gap-1.5">{controls}</span>
            </div>
          )} />
      ) : (
        <div className="flex w-(--point-pill-w) flex-col gap-2">
          <PointPill wide={captures.length > 0 || words.length > 34} chips={chips} picture={picture}
            avatar={<button type="button" onClick={() => setMenu((open) => !open)} aria-expanded={menu} aria-label={t("point.chat.askBot")} title={name}
              className="block rounded-full">{avatar(bot, 28)}</button>}
            field={field(t("point.card.placeholder", { name }), true)} controls={controls} />
          {bots?.length === 0 ? <div data-point-no-bot="" className="px-3 text-[13px] text-ink-secondary">{t("point.noBot")}</div> : null}
          {reply.state === "failed" ? <div data-point-failed="" className="px-3 text-[13px] text-ink-secondary">{t("point.chat.failed")}</div> : null}
          {menu ? <div className="w-[min(100%,var(--point-pill-w))] [&>[data-point-menu]]:mx-0 [&>[data-point-menu]]:mt-0">{menuView}</div> : null}
        </div>
      )}
    </div>
  );
}
