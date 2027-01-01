import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ImagePlus } from "lucide-react";
import { BotAvatar } from "../Avatar";
import { slotColors } from "../composer-simple";
import { PointPicturePreview } from "./PointPicturePreview";
import { PointChips } from "./PointChips";
import { PointRecordingChip } from "./PointRecordingChip";
import { PointAddHint, PointChat, PointMenu } from "./PointChat";
import { PointField, PointPill, PointSendControls } from "./PointPill";
import { usePointCaptures } from "./usePointCaptures";
import { usePointConversation, IDLE } from "./usePointConversation";
import { usePointVoice } from "./usePointVoice";
import { recordingLabel } from "./RecordingReview";
import { t } from "@/lib/i18n";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { useColorUserBubbles } from "@/lib/user-bubble-preference";
import { PointSendCancelled, pointBotKey, POINT_DESTINATION_KEY, POINT_THREADS_KEY, readPointBot, readPointDestination, pointBot, pointDelivery, pointThreadFor, rememberPointBot, rememberPointDestination, sendPoint, type PointBot, type PointCapture, type PointDelivery, type PointDestination, type PointRecording, type PointThread } from "@/lib/point-chat";
import { api, ApiError } from "@/state/api";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";
import type { MausColor } from "@/lib/mascot";

/** The room the page keeps around what it draws, for its shadow (electron/point-panels.mjs POINT_CARD.inset). */
const INSET = 14;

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

/** Show and tell's input and little chat (electron/point-panels.mjs): captures land as chips, Send asks the bot in its
 * own quiet Show and tell conversation, and the reply streams in. Each opening is its own exchange: closing drops
 * whatever an earlier send still brings back. */
export function PointPopup({ bridge }: { bridge: PointCardBridge }) {
  const picker = bridge.paired?.list || bridge.paired?.create ? bridge.paired : undefined;
  const scope = bridge.paired?.scope;
  const botKey = pointBotKey(scope);
  const threadsKey = scope ? `${POINT_THREADS_KEY}.${scope}` : POINT_THREADS_KEY;
  const preferred = useCallback((list: PointBot[]) =>
    picker ? pointBot(list, null, null) : scope ? pointBot(list, readPointBot(botKey), null) : pointBot(list), [picker, scope, botKey]);
  const intake = usePointCaptures(bridge);
  const { captures, recording } = intake;
  const [words, setWords] = useState("");
  const [bots, setBots] = useState<PointBot[] | null>(null);
  const [botId, setBotId] = useState<string | null>(null);
  const [destination, setDestination] = useState<PointDestination>(() => readPointDestination());
  const bot = bots?.find(each => each.id === botId) ?? null;
  const [thread, setThread] = useState<PointThread | null>(null);
  const conversation = usePointConversation();
  const { talk, setTalk } = conversation;
  const { lines, reply } = talk;
  const [sending, setSending] = useState(false);
  const [access, setAccess] = useState({ screenRecording: true, asked: false });
  const [menu, setMenu] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [hint, setHint] = useState(false);
  const [app, setApp] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const attempt = useRef<{ delivery: PointDelivery; bot: PointBot; words: string; captures: PointCapture[]; recording: PointRecording | null; where?: PointThread } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const voice = usePointVoice({ bridge, setWords });
  const colorMine = useColorUserBubbles();
  // The chat opens with the person's own line, before the conversation is known.
  const chat = Boolean(thread) || talk.lines.length > 0;

  // Show and tell in the app's window names the bot a point asks: the next exchange asks it, never one already open.
  const hasDraft = Boolean(thread || captures.length || recording || words || voice.listening);
  useLayoutEffect(() => {
    if (hasDraft) return;
    const heard = (event: StorageEvent) => {
      if (!picker && event.key === botKey && !attempt.current) setBotId(preferred(bots ?? [])?.id ?? null);
      if (event.key === POINT_DESTINATION_KEY && !attempt.current) setDestination(readPointDestination());
    };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  }, [picker, bots, hasDraft, botKey, preferred]);

  const stopListening = conversation.close;
  const listen = conversation.listen;

  const cancelDelivery = useCallback(() => {
    generation.current += 1;
    attempt.current?.delivery.abort.abort();
    attempt.current = null;
  }, []);
  useLayoutEffect(() => cancelDelivery, [cancelDelivery]);

  const botRead = useRef({ pending: false, at: 0 });
  const loadBots = useCallback(() => {
    if (picker || botRead.current.pending || Date.now() - botRead.current.at < 30_000) return;
    botRead.current.pending = true;
    void api<{ bots?: PointBot[] }>("/api/bots?messages=0", { timeoutMs: 8_000 }).then((listing) => {
      botRead.current.at = Date.now();
      const list = (listing.bots ?? []).filter((each) => !each.hidden || each.defaultBot);
      const pending = attempt.current;
      if (pending && !list.some(each => each.id === pending.bot.id)) {
        cancelDelivery();
        stopListening();
        setThread(null);
        setTalk({ lines: [], reply: IDLE });
        setSending(false);
        setRetrying(false);
      }
      setBots(list);
      setBotId(current => current ?? preferred(list)?.id ?? null);
    }, () => {}).finally(() => { botRead.current.pending = false; });
  }, [picker, cancelDelivery, stopListening, setTalk, preferred]);

  const loadChoices = useCallback(() => {
    const mine = generation.current;
    void picker?.list?.().then(list => {
      if (!list || generation.current !== mine) return;
      setBots(list);
      setBotId(preferred(list)?.id ?? null);
    }, () => {
      if (generation.current === mine) setBots([]);
    });
  }, [picker, preferred]);

  const reset = useCallback(() => {
    cancelDelivery();
    voice.stop();
    stopListening();
    intake.clear();
    setRetrying(false);
    setWords("");
    setThread(null);
    setTalk({ lines: [], reply: IDLE });
    setSending(false);
    setMenu(false);
    setHint(false);
    setApp(null);
    setPreview(null);
    botRead.current.at = 0;
    if (picker) setBots(null);
    setBotId(picker ? null : preferred(bots ?? [])?.id ?? null);
    setDestination(readPointDestination());
  }, [picker, bots, cancelDelivery, stopListening, voice.stop, intake.clear, setTalk, preferred]);

  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => window.removeEventListener("pagehide", reset);
  }, [reset]);

  useEffect(() => bridge.listen((message: PointCardMessage) => {
    if (voice.heard(message)) return;
    const spoken = intake.heard(message);
    if (spoken) setWords(now => now.trim() ? `${now.trimEnd()} ${spoken}` : spoken);
    switch (message.kind) {
      case "visible":
        loadChoices();
        break;
      case "recording":
        loadBots();
        setApp((current) => current ?? message.value.app);
        requestAnimationFrame(() => box.current?.querySelector<HTMLTextAreaElement>("[data-point-field]")?.focus());
        break;
      case "capture":
        loadBots();
        setApp((current) => current ?? message.value.app);
        requestAnimationFrame(() => box.current?.querySelector<HTMLTextAreaElement>("[data-point-field]")?.focus());
        break;
      case "picture":
        if ("error" in message.value && message.value.error === "no-access") setAccess(now => ({ ...now, screenRecording: false, asked: now.asked || (("asked" in message.value && message.value.asked === true)) }));
        break;
      case "access":
        setAccess(message.value);
        break;
      case "reset":
        reset();
        break;
    }
  }), [bridge, loadChoices, loadBots, reset, voice.heard, intake.heard]);

  useEffect(() => { loadBots(); }, [loadBots]);

  // The pointer wears the bot's name and the app's accent.
  useEffect(() => {
    const { accent, dark } = lookOf();
    bridge.look(accent, dark, bot?.name ?? "");
  }, [bridge, bot]);

  const busy = sending || reply.state === "working";
  useEffect(() => { bridge.mode(chat, busy); }, [bridge, chat, busy]);

  // The window is the size of what the page draws, its shadow included. The page can be no wider than the window, so
  // what grows past it (a pill widened by a chip) is measured by how far it overflows.
  const told = useRef("");
  const tell = useCallback(() => {
    const node = box.current;
    if (!node) return;
    const width = Math.ceil(node.scrollWidth > node.offsetWidth ? node.scrollWidth + INSET : node.offsetWidth), height = Math.ceil(node.offsetHeight);
    if (told.current === `${width}x${height}`) return;
    told.current = `${width}x${height}`;
    bridge.size(width, height);
  }, [bridge]);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    tell();
    const watch = new ResizeObserver(tell);
    watch.observe(node);
    return () => watch.disconnect();
  }, [tell]);
  useLayoutEffect(tell);

  const send = async () => {
    if (!bot || sending || voice.listening || intake.pending) return;
    const pending = attempt.current ?? (words.trim() || recording ? { delivery: pointDelivery(), bot, words: words.trim(), captures: [...captures], recording } : null);
    if (!pending) return;
    attempt.current = pending;
    const mine = generation.current;
    const live = () => generation.current === mine;
    const lineId = `sent-${pending.delivery.id}`;
    if (picker) stopListening();
    setSending(true);
    setRetrying(false);
    setMenu(false);
    setTalk(now => ({ lines: now.lines.some(line => line.id === lineId) ? now.lines : [...now.lines, { id: lineId, role: "user", text: pending.words || (pending.recording ? recordingLabel(pending.recording.pick) : ""), app: pending.captures[0]?.app ?? app, icon: pending.captures[0]?.icon ?? null }], reply: { state: "working", streaming: "" } }));
    try {
      const where = pending.where ?? (thread?.botId === pending.bot.id ? thread : await pointThreadFor(pending.bot, pending.delivery.id, pending.delivery.abort.signal, threadsKey, picker, destination));
      pending.where = where;
      if (!live()) return;
      if (destination === "reused" && !pending.bot.tasks?.some((each) => each.threadId === where.threadId)) {
        setBots((list) => list?.map((each) => each.id === where.botId
          ? { ...each, tasks: [{ threadId: where.threadId, quiet: true }, ...(each.tasks ?? [])] }
          : each) ?? null);
      }
      setThread(where);
      if (!picker) await listen(where);
      if (!live()) return;
      if (!picker) rememberPointBot(pending.bot.id, botKey);
      await sendPoint(where, pending.words, pending.captures, pending.delivery, pending.recording, bridge.paired);
      if (!live()) return;
      attempt.current = null;
      setWords(now => now.trim() === pending.words ? "" : now.trimStart().startsWith(pending.words) ? now.trimStart().slice(pending.words.length).trimStart() : now);
      intake.set(intake.current.current.filter(each => !pending.captures.some(sent => sent.id === each.id)));
      if (pending.recording && intake.recording?.id === pending.recording.id) intake.setRecording(null);
      if (picker?.replies) conversation.follow(where, picker.replies);
      else if (picker) setTalk(now => ({ ...now, reply: IDLE }));
      else void conversation.recover();
    } catch (error) {
      if (!live()) return;
      if (error instanceof PointSendCancelled || (error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status))) {
        attempt.current = null;
        setTalk(now => ({ ...now, lines: now.lines.filter(line => line.id !== lineId) }));
      }
      setRetrying(attempt.current !== null);
      setTalk(now => ({ ...now, reply: { state: "failed", streaming: "" } }));
    } finally { if (live()) setSending(false); }
  };

  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") { event.preventDefault(); if (menu) setMenu(false); else bridge.close(); }
    else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  };

  const remove = (id: number) => { if (!attempt.current) intake.remove(id); };

  const chooseBot = (next: PointBot) => {
    if (attempt.current || next.id === bot?.id) return;
    generation.current += 1;
    setBotId(next.id);
    setMenu(false);
    if (!picker) rememberPointBot(next.id, botKey);
    // Another bot is another conversation: what was said here stays in this one.
    if (thread && next.id !== thread.botId) { stopListening(); setThread(null); setTalk({ lines: [], reply: IDLE }); setSending(false); }
  };

  const chooseDestination = (next: PointDestination) => {
    if (attempt.current) return;
    setMenu(false);
    if (next === destination) return;
    setDestination(next);
    rememberPointDestination(next);
    if (thread) { generation.current += 1; stopListening(); setThread(null); setTalk({ lines: [], reply: IDLE }); setSending(false); }
  };

  const avatar = (shown: PointBot | null, size: number) => (shown
    ? <BotAvatar bot={asBot(shown)} size={size} />
    : <span className="block rounded-full bg-ink/[0.08]" style={{ width: size, height: size }} />);
  const button = slotColors((bot?.color as MausColor | undefined) ?? undefined, false).button;
  const bubble = useMemo(() => (colorMine && bot?.color ? userBubbleStyle(bot.color as MausColor) : undefined), [colorMine, bot?.color]);
  const canSend = Boolean((words.trim() || recording) && bot && !sending && !intake.pending && !voice.listening);
  const chips = <>
    {recording ? <PointRecordingChip recording={recording} locked={sending || retrying} onRemove={() => { if (!attempt.current) intake.setRecording(null); }}
      onRemoveStep={(index) => { if (!attempt.current) intake.removeStep(index); }} /> : null}
    <PointChips captures={captures} onRemove={remove} locked={sending || retrying} onPreview={setPreview} />
    {captures.find(each => each.id === preview)?.picture ? <PointPicturePreview capture={captures.find(each => each.id === preview)!} locked={sending || retrying}
      onClose={() => setPreview(null)} onScope={wholeScreen => intake.set(intake.current.current.map(each => each.id === preview ? { ...each, wholeScreen } : each))} /> : null}
    {intake.pending ? <p role="status" className="px-1 text-[12px] text-ink-secondary">{t("point.picture.preparing")}</p> : null}
    {intake.limited ? <p role="status" className="px-1 text-[12px] text-ink-secondary">{t("point.capture.limit")}</p> : null}
    {captures.some(each => each.missing) ? <p role="status" className="px-1 text-[12px] text-ink-secondary">{t("point.picture.missing")}</p> : null}
    {voice.error ? <p role="alert" className="px-1 text-[12px] text-danger">{t(voice.error === "permission" ? "point.voice.permission" : voice.error === "download" ? "point.voice.downloadFailed" : "point.voice.failed")}</p> : null}
    {voice.preparing !== null ? <div data-point-voice-ready="" className="px-1 text-[12px] text-ink-tertiary">{t("point.voice.downloading", voice.preparing)}<button type="button" className="ui-button ui-button-sm ui-button-ghost" onClick={() => bridge.cancelVoiceDownload?.()}>{t("point.voice.cancelDownload")}</button></div> : null}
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
    <PointField value={words} readOnly={sending || retrying} onChange={value => { if (!attempt.current) setWords(value); }} onKeyDown={keys} autoFocus={focus} placeholder={placeholder} label={t("point.card.inputAria")} />
  );
  const controls = <PointSendControls retrying={retrying} working={!picker && reply.state === "working" && !sending} onStop={conversation.stop} canSend={canSend} onSend={() => void send()} button={button} listening={voice.listening} onMic={sending || retrying ? undefined : () => voice.toggle(words)} />;
  const menuView = (
    <PointMenu onClose={() => setMenu(false)} disabled={sending || retrying} bots={bots ?? []} current={bot?.id ?? null} avatarOf={(each) => avatar(each, 22)} canOpen={chat && !picker}
      destination={destination} onPick={chooseBot} onDestination={chooseDestination}
      onOpenInApp={() => { if (thread && !picker) bridge.openInApp(thread.botId, thread.threadId); }} />
  );

  return (
    <div ref={box} data-point-popup="" data-mode={chat ? "chat" : "input"} className="w-max max-w-full" style={{ padding: INSET, ["--point-pill-w" as string]: `${pillWidth(words, captures.length + (recording ? 1 : 0))}px` }}>
      {chat ? (
        <PointChat retrying={retrying} avatar={avatar(bot, 24)} name={name} lines={lines} reply={reply} app={lines.find((line) => line.role === "user")?.app ?? app}
          appIcon={lines.find((line) => line.role === "user")?.icon
            ? <img src={lines.find((line) => line.role === "user")!.icon!} alt="" className="size-6 shrink-0" />
            : <span aria-hidden="true" className="size-5 shrink-0 rounded-[6px] bg-ink/[0.08]" />}
          bubble={bubble} menuOpen={menu} menu={menuView} onMenu={() => setMenu((open) => !open)} onClose={() => bridge.close()}
          onDrag={(dx, dy) => bridge.drag(dx, dy)} onOpenInApp={() => { if (thread) bridge.openInApp(thread.botId, thread.threadId); }}
          chips={<>{conversation.disconnected ? <p role="status" className="text-[12px] text-ink-secondary">{t("point.chat.reconnecting")}</p> : null}{conversation.stopError ? <p role="alert" className="text-[12px] text-danger">{t("point.chat.stopFailed")}</p> : null}{chips}{picture}{hint ? <div className="px-1 text-[12px] text-ink-tertiary">{t("point.chat.addHint")}</div> : null}</>}
          composer={(
            <div className="flex items-end gap-2">
              <PointAddHint open={hint} onToggle={() => setHint((open) => !open)} />
              <div className="min-w-0 flex-1 py-[3px]">{field(t("composer.placeholder.bot", { name }), true)}</div>
              <span className="flex shrink-0 items-center gap-1.5">{controls}</span>
            </div>
          )} />
      ) : (
        <div className="flex w-(--point-pill-w) flex-col gap-2">
          <PointPill wide={captures.length > 0 || Boolean(recording) || words.length > 34} chips={chips} picture={picture}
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
