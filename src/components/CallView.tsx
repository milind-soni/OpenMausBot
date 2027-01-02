// Half-duplex: the dictation helper is Apple's SFSpeechRecognizer on raw AVAudioEngine input with no echo cancellation,
// so a mic open during playback transcribes the bot's own voice back. The buffer-backed recognizer does not finalize on
// silence; the helper ends the stream.
import { useCallback, useEffect, useLayoutEffect, useId, useRef, useState } from "react";
import { AudioLines, Check, ChevronDown, Phone, PhoneOff } from "lucide-react";

import { useShowThreads } from "@/lib/thread-preferences";
import { openBot, visibleMessages, type Bot, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { isNewChatThread } from "@/state/new-chat";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { callKey, currentCall, endCall, newSince, startCall, useOnCall } from "@/lib/call";
import { useCallLevel } from "@/lib/call-level";
import { CALL_MODES, callModeHint, effectiveCallMode, setCallMode, useCallMode, type CallMode } from "@/lib/call-mode";
import { chineseConsent, NO, YES } from "../../shared/call-consent";
import { dismissStartPrompt, hangUpLiveCall, isLiveCallRunning, startLiveCall, useLiveMedia } from "@/lib/live-call-media";
import { t } from "@/lib/i18n";
import { speaker } from "@/lib/tts";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { useSpeech } from "@/lib/tts/useSpeech";
import { pushToTalkKeys, usePushToTalk } from "@/lib/push-to-talk";
import { BotAvatar } from "./Avatar";
import { navigateThreadMenu } from "./BotProjects";
import { LiveKeyNeeded } from "./LiveKeyNeeded";
import { liveLineHeldElsewhere } from "./LiveCallBar";
import { isRoutineApproval, isSkillApproval, pendingApprovals, spokenApprovalPrompt } from "./PendingApproval";
import { titledCard } from "./ApprovalCard";
import { callStarted } from "@/lib/product-events";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { callCapabilityHelp, turnsNeedNewerApp, type CallCapabilityHelp } from "@/lib/call-capability";
import { onCallStartRequest } from "@/lib/call-start-request";
import { callSpeechEndFix, callSpeechEndNote, listenKeyId, missingListenKey, speechBridge, speechCapabilities } from "@/lib/speech";
import { callPauseMs } from "../../shared/live-call";
import { openKeySettings } from "./keys/key-focus";
import { MeetingVoices } from "./MeetingVoices";
import { VoiceSetupDialog } from "./lazy-screens";
import { openBotSettings } from "./bot-panel/panel-link";
import { MENU_SHEET } from "./menu-recipe";
import { useRoomSpeech } from "@/lib/use-room-speech";
import { TurnsCallGuard, turnsCallKey } from "./TurnsCallGuard";
import { TurnsCallBar } from "./TurnsCallBar";
import { TurnsCallVoice, turnsPhase, type TurnsPhase as Phase, type TurnsVoiceOptions } from "@/lib/turns-call-voice";
import { planFinalOnlySpeech } from "@/lib/turns-final-only";
import { onStopPressed } from "@/lib/stop-turn";
import { liveReplies, liveRepliesLost, onLiveReplies } from "@/state/live-reply";
import { isStoppedTurnName } from "../../shared/client-cancel";
import type { KeyId } from "./keys/key-catalog";

/** `panel`: the small round button beside the bot in its panel, with no chevron. It leaves the composer's + menu to the
 * composer's own button: two buttons answering it would start two calls. */
export type CallButtonPlacement = "header" | "composer" | "panel";

/** Each bot's Live start from a blank chat, kept outside the button: making the conversation changes the chat's thread,
 * which remounts the composer and the button inside it. */
const liveStarts = new Map<string, { request: number; waiting: number }>();
function liveStartOf(botId: string): { request: number; waiting: number } {
  let pending = liveStarts.get(botId);
  if (!pending) liveStarts.set(botId, (pending = { request: 0, waiting: 0 }));
  return pending;
}

/** `fill` (Simple composer): a round button in that colour with its glyph in `ink`, and no chevron; the + menu picks the
 * call mode. */
/** `inverse` (phone composer): a round ink-coloured button with an app-coloured glyph: white on Midnight, dark on Meadow. */
/** `modeMenu: false` drops the call-mode chevron beside the button, for a composer whose + menu offers the modes. */
export function CallButton({ bot, placement = "header", fill, ink, inverse, modeMenu }: { bot: Bot; placement?: CallButtonPlacement; fill?: string; ink?: string; inverse?: boolean; modeMenu?: boolean }) {
  const store = useStoreRef();
  return (
    <CallTargetButton
      placement={placement}
      fill={fill}
      ink={ink}
      inverse={inverse}
      modeMenu={modeMenu}
      nativeRoom={Boolean(globalThis.window?.ogb?.roomSpeech)}
      targetId={bot.id}
      targetName={bot.name}
      threadId={bot.threadId}
      liveOverride={bot.liveOverride?.provider}
      voices={[bot.voice]}
      setupBotId={bot.id}
      requireExplicitVoices={false}
      liveCapable
      onStart={(mode) => callStarted(store.state().instances, bot.modelSelection?.instanceId, mode)}
    />
  );
}

export function CallTargetButton({
  targetId,
  targetName,
  threadId,
  liveOverride,
  voices,
  setupBotId,
  meetingMembers,
  requireExplicitVoices,
  nativeRoom = false,
  liveCapable = false,
  onStart,
  startTurns,
  placement = "header",
  fill,
  ink = "#ffffff",
  inverse,
  modeMenu = true,
}: {
  placement?: CallButtonPlacement;
  fill?: string;
  ink?: string;
  inverse?: boolean;
  modeMenu?: boolean;
  targetId: string;
  targetName: string;
  threadId?: string;
  liveOverride?: NonNullable<Bot["liveOverride"]>["provider"];
  voices: Array<string | undefined>;
  setupBotId?: string;
  meetingMembers?: Bot[];
  requireExplicitVoices: boolean;
  nativeRoom?: boolean;
  liveCapable?: boolean;
  onStart: (mode: CallMode) => void;
  /** Starts the Take turns call in place of this button, once voice and dictation are ready: a room meeting makes its
   * thread first. */
  startTurns?: () => void;
}) {
  const { config, liveCall } = useStoreSelector((state) => ({ config: state.config, liveCall: state.liveCall }), sameFields);
  const { dispatch, flushBotPatches } = useStoreActions();
  const showThreads = useShowThreads();
  const { capabilities: desktop, ready: capabilitiesReady } = useDesktopCapabilities();
  const capabilities = meetingMembers ? speechCapabilities(desktop, config) : desktop;
  const media = useLiveMedia();
  const liveThreadId = liveCapable ? threadId : undefined;
  const canLive = liveThreadId !== undefined;
  // Check Live first: startCall also marks the target as on a call.
  const liveRunning = isLiveCallRunning(media.phase);
  const onLiveCall = canLive && liveRunning && media.botId === targetId;
  const liveElsewhere = liveRunning && media.botId !== targetId;
  const onCall = useOnCall() === targetId;
  const active = onCall || onLiveCall;
  const remoteClient = globalThis.window?.ogb?.remoteClient?.active === true;
  const missingKey = capabilitiesReady ? missingListenKey(capabilities, config) : null;
  const capabilityHelp = !capabilitiesReady ? null : nativeRoom
    ? turnsNeedNewerApp(config)
    : callCapabilityHelp(capabilities, Boolean(speechBridge(config)?.speechStart), missingKey);
  const supported = capabilitiesReady && !capabilityHelp;
  const localVoice = localSystemVoiceActive();
  const configured = localVoice || Boolean(config?.tts?.configured);
  const everyTargetHasVoice = voices.length > 0 && voices.every((voice) => Boolean(voice));
  const voiceReady =
    localVoice ||
    (configured && (requireExplicitVoices ? everyTargetHasVoice : Boolean(config?.tts?.ready || everyTargetHasVoice)));
  const turnsCanRun = !capabilitiesReady || (nativeRoom ? !capabilityHelp : capabilities.dictation.available);
  const mode = effectiveCallMode(useCallMode(), { turnsCanRun, canLive });
  const liveMode = canLive && mode === "live";
  const turnsReady = capabilitiesReady && supported && voiceReady;
  const unavailable = !active && !liveElsewhere && !liveMode && !turnsReady;
  const lineHeldElsewhere = liveMode && !onCall && liveLineHeldElsewhere(media, liveCall);
  const voiceSetupRequired = capabilitiesReady && supported && !voiceReady;
  const cloudHome = config?.cloudHome === true;
  const [helpOpen, setHelpOpen] = useState(false);
  const [roomSetup, setRoomSetup] = useState(false);
  const canSetRoom = voiceSetupRequired && meetingMembers?.length && !remoteClient && !cloudHome && capabilities.host.platform === "darwin" && (!configured || config?.tts?.provider === "system");
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const [voiceSetupBotId, setVoiceSetupBotId] = useState(setupBotId);
  if (voiceSetupRequired && setupBotId !== voiceSetupBotId) setVoiceSetupBotId(setupBotId);
  const shownSetupBotId = voiceSetupRequired ? setupBotId : voiceSetupBotId;
  const needSetupBot = Boolean((voiceSetupRequired || voiceSetupOpen) && shownSetupBotId);
  const { setupBot, elsewhereName } = useStoreSelector((state) => ({
    setupBot: needSetupBot ? state.bots.find((candidate) => candidate.id === shownSetupBotId) : undefined,
    elsewhereName: liveElsewhere ? state.bots.find((candidate) => candidate.id === media.botId)?.name : undefined,
  }), sameFields);
  const helpMotion = useMenuMotion(Boolean(unavailable && helpOpen));
  const [menuOpen, setMenuOpen] = useState(false);
  const startPrompt = canLive && !active && media.needsKey && media.botId === targetId;
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const chevronRef = useRef<HTMLButtonElement>(null);
  const keyRef = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const menuId = useId();
  const keyId = useId();
  const composer = placement === "composer";
  const round = Boolean(fill) || Boolean(inverse) || placement === "panel" || !modeMenu;
  const label = active
    ? t("call.hangUpOn", { name: targetName })
    : liveElsewhere
      ? elsewhereName ? t("call.live.pill", { name: elsewhereName }) : t("call.live.badge")
      : liveMode
      ? t("call.live.callWith", { name: targetName })
      : !capabilitiesReady
      ? t("call.turns.checking")
      : !supported
        ? capabilityHelp?.label ?? t("call.turns.unavailable")
        : !configured
          ? t("call.turns.setUpVoice")
          : !voiceReady
            ? t("call.turns.pickVoice")
            : t("call.turns.callName", { name: targetName });

  const reason = !capabilitiesReady
    ? t("call.turns.checkingReason")
    : capabilityHelp
      ? capabilityHelp.reason
        : !configured
          ? t(capabilities.host.platform === "win32" ? "call.turns.setUpVoiceReasonWindows" : "call.turns.setUpVoiceReason")
          : !voiceReady
            ? voices.length > 1
              ? t("call.turns.groupVoicesReason")
              : t("call.turns.pickVoiceReason")
            : "";

  const closePopovers = useCallback(() => {
    setHelpOpen(false);
    setMenuOpen(false);
    dismissStartPrompt(targetId);
  }, [targetId]);

  useEffect(() => () => dismissStartPrompt(targetId), [targetId]);

  // A Live call from a blank chat starts once its conversation is made and its held settings are saved; a later start
  // or a Turns call cancels it, and pressing Live again meanwhile waits for that same start.
  useEffect(() => { if (onCall) liveStartOf(targetId).request++; }, [onCall, targetId]);
  const start = (next: CallMode) => {
    setHelpOpen(false);
    setMenuOpen(false);
    for (const [other, start] of liveStarts) {
      if (other !== targetId) {
        start.request++;
        liveStarts.delete(other);
      }
    }
    const pending = liveStartOf(targetId);
    if (next === "live" && pending.waiting && pending.waiting === pending.request) return;
    const request = ++pending.request;
    if (next === "live" && liveThreadId !== undefined) {
      onStart("live");
      const live = async (thread: string) => {
        const saved = await flushBotPatches?.(targetId);
        if (pending.waiting === request) pending.waiting = 0;
        const provider = (saved ? saved.liveOverride?.provider : liveOverride) ?? config?.live?.provider;
        const verbatim = provider === "gemini" && config?.live?.freeTalk !== true ? { verbatim: { voiceId: voices[0], playbackRate: config?.tts?.playbackRate } } : {};
        if (pending.request === request) void startLiveCall({ botId: targetId, threadId: thread, provider, ...verbatim });
      };
      pending.waiting = request;
      if (isNewChatThread(liveThreadId)) {
        const failed = () => { if (pending.waiting === request) pending.waiting = 0; };
        dispatch({ type: "makeNewChat", botId: targetId, threadId: liveThreadId, onMade: live, onError: failed });
      } else void live(liveThreadId);
      return;
    }
    if (canSetRoom) { setRoomSetup(true); return; }
    if (!turnsReady) {
      setHelpOpen(true);
      return;
    }
    onStart("turns");
    if (startTurns) startTurns();
    else startCall(targetId);
  };

  // The Simple composer's + menu: the same choice as this button's own call-mode menu, which it replaces there.
  const requestedStart = useRef<(next: CallMode) => void>(() => {});
  requestedStart.current = (next) => {
    // Hidden below while Live's line is held on another device: the + menu must not start a second call either.
    if (active || liveElsewhere || (next === "live" && !canLive) || lineHeldElsewhere) return;
    closePopovers();
    setCallMode(next);
    start(next);
  };
  const answersPlusMenu = placement !== "panel";
  useEffect(() => answersPlusMenu ? onCallStartRequest(targetId, (next) => requestedStart.current(next)) : undefined, [targetId, answersPlusMenu]);

  const popoverOpen = helpOpen || menuOpen || startPrompt;
  useEffect(() => {
    if (!popoverOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) closePopovers();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closePopovers();
      (menuOpen ? chevronRef : buttonRef).current?.focus();
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [popoverOpen, menuOpen, closePopovers]);

  const keyShown = useRef(startPrompt);
  useEffect(() => {
    const opened = startPrompt && !keyShown.current;
    keyShown.current = startPrompt;
    if (opened) keyRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [startPrompt]);

  if (lineHeldElsewhere) return null;
  return (
    <div ref={rootRef} data-call-root={placement} className="relative flex items-center gap-0.5">
      <button
        ref={buttonRef}
        disabled={liveElsewhere || (onLiveCall && media.phase === "ending")}
        onClick={() => {
          if (onLiveCall) {
            void hangUpLiveCall();
            return;
          }
          if (onCall) return endCall(targetId);
          if (startPrompt) {
            closePopovers();
            return;
          }
          if (canSetRoom) { start("turns"); return; }
          if (unavailable) {
            setMenuOpen(false);
            setHelpOpen((open) => !open);
            return;
          }
          start(liveMode ? "live" : "turns");
        }}
        aria-expanded={unavailable ? helpOpen : startPrompt ? true : undefined}
        aria-controls={unavailable ? helpId : startPrompt ? keyId : undefined}
        aria-label={label}
        title={label}
        data-call-button={placement}
        style={fill && !active ? { backgroundColor: fill, color: ink } : undefined}
        className={cn(
          "relative flex shrink-0 items-center justify-center disabled:opacity-60",
          round ? "rounded-full transition-[color,background,filter]" : "rounded-l-3xl rounded-r-lg active:rounded-3xl transition-[color,background,border-radius]",
          composer && fill ? "size-7" : composer || placement === "panel" ? "size-8" : "size-9",
          active
            ? "bg-danger text-white hover:brightness-110"
            : inverse
              ? "bg-ink text-app hover:opacity-90 max-md:size-9"
            : fill
              ? "hover:brightness-110"
            : placement === "panel"
              ? unavailable ? "bg-ink/[0.06] text-ink-tertiary hover:text-ink-secondary" : "bg-ink/[0.06] text-ink hover:bg-ink/[0.11]"
            : composer
              ? unavailable
                ? "bg-control text-ink-tertiary hover:text-ink-secondary"
                : "bg-control text-ink hover:bg-raised-hover"
              : unavailable
                ? "text-ink-tertiary hover:bg-raised-hover hover:text-ink-secondary"
                : "text-ink-secondary hover:bg-raised-hover hover:text-ink",
        )}
      >
        {active
          ? <PhoneOff size={composer || round ? 15 : 17} />
          : composer ? fill ? <AudioLines size={16} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" /> : <AudioLines size={16} aria-hidden="true" /> : <Phone size={round ? 15 : 17} />}
        {unavailable && (
          <span className="absolute right-1 top-1 size-1.5 rounded-full bg-warning ring-2 ring-app" aria-hidden="true" />
        )}
      </button>
      {canLive && !round && (
        <button
          ref={chevronRef}
          type="button"
          disabled={active || liveElsewhere}
          onClick={() => {
            const opening = !menuOpen;
            closePopovers();
            setMenuOpen(opening);
          }}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          aria-label={t("call.mode.menu")}
          title={t("call.mode.menu")}
          className={cn(
              "grid place-content-center",
              "bg-control w-8 hover:bg-raised-hover text-ink-secondary hover:text-ink disabled:opacity-40 transition-colors",
              "rounded-l-lg rounded-r-3xl active:rounded-3xl transition-[color,background,border-radius]",
              composer ? "h-8" : "h-9"
            )}
        >
          <ChevronDown size={13} className={cn("transition-transform", menuOpen && "rotate-180")} />
        </button>
      )}

      {menuOpen && (
        <CallModeMenu
          id={menuId}
          mode={mode}
          turnsUnavailable={turnsCanRun ? null : capabilityHelp}
          placement={placement}
          cloudHome={cloudHome}
          onClose={closePopovers}
          onChoose={(next) => {
            setCallMode(next);
            start(next);
          }}
        />
      )}

      {startPrompt && (
        <div
          ref={keyRef}
          id={keyId}
          className={cn("animate-menu-in absolute right-0 z-30 max-h-[calc(100dvh-80px)] w-[340px] max-w-[90vw] overflow-y-auto overscroll-contain rounded-xl shadow-2xl", composer ? "bottom-full mb-1.5" : "top-full mt-1.5")}
        >
          <LiveKeyNeeded override={liveOverride} />
        </div>
      )}

      {helpMotion.shown && (
        <div
          id={helpId}
          role="group"
          aria-label={t("call.turns.unavailable")}
          className={cn("absolute right-0 z-30 w-[280px]", composer ? "bottom-full mb-1.5" : "mt-1.5", "rounded-xl border border-hairline bg-panel p-3 text-left shadow-2xl", helpMotion.className)} {...helpMotion.exitProps}
        >
          <div className="text-[13px] font-medium text-ink">{t("call.turns.unavailable")}</div>
          <div className="mt-1 text-[12px] leading-[1.45] text-ink-secondary">{reason}</div>
          {missingKey ? (
            <button
              type="button"
              data-call-add-key={missingKey}
              onClick={() => {
                closePopovers();
                dispatch(openKeySettings(listenKeyId(missingKey)));
              }}
              className="mt-2.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink hover:brightness-110"
            >
              {t("call.turns.addListenKey")}
            </button>
          ) : canLive && !(voiceSetupRequired && setupBot) && (
            <button
              type="button"
              onClick={() => {
                setCallMode("live");
                start("live");
              }}
              className="mt-2.5 mr-2 rounded-lg border border-hairline px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-raised"
              title={callModeHint("live", { cloudHome, config })}
            >
              {t("call.live.startInstead")}
            </button>
          )}
          {voiceSetupRequired && setupBot && (
            <button
              type="button"
              aria-haspopup={remoteClient ? undefined : "dialog"}
              data-voice-setup-open
              onClick={() => {
                setHelpOpen(false);
                if (remoteClient) {
                  if (setupBot.id !== targetId) openBot(dispatch, setupBot, showThreads);
                  openBotSettings(dispatch, "voice");
                  return;
                }
                setVoiceSetupOpen(true);
              }}
              className="mt-2.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink hover:brightness-110"
            >
              {t("call.voiceSetup.open")}
            </button>
          )}
        </div>
      )}

      {roomSetup && meetingMembers && (
        <MeetingVoices members={meetingMembers} enabled={config?.tts?.provider === "system"}
          onClose={() => setRoomSetup(false)}
          onOther={() => { setRoomSetup(false); setVoiceSetupOpen(true); }}
          onStart={() => { setRoomSetup(false); onStart("turns"); startTurns?.(); }} />
      )}
      {voiceSetupOpen && setupBot && (
        <VoiceSetupDialog
          bot={setupBot}
          callName={targetName}
          ready={supported && voiceReady}
          returnFocusRef={buttonRef}
          onClose={() => setVoiceSetupOpen(false)}
          onStartCall={() => {
            setVoiceSetupOpen(false);
            start("turns");
          }}
        />
      )}
    </div>
  );
}

export function CallModeMenu({ id, mode, onChoose, onClose, placement = "header", cloudHome = false, turnsUnavailable = null }: {
  id: string;
  mode: CallMode;
  turnsUnavailable?: CallCapabilityHelp | null;
  placement?: CallButtonPlacement;
  cloudHome?: boolean;
  onChoose: (mode: CallMode) => void;
  onClose: () => void;
}) {
  const config = useStoreSelector((state) => state.config);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
  }, []);
  return (
    <div
      ref={ref}
      id={id}
      role="menu"
      aria-label={t("call.mode.menu")}
      onKeyDown={(event) => {
        if (event.key === "Tab") onClose();
        else navigateThreadMenu(event);
      }}
      className={cn("animate-menu-in absolute right-0 z-30 w-[280px] text-left", MENU_SHEET, placement === "composer" ? "bottom-full mb-1.5" : "top-full mt-1.5")}
    >
      {CALL_MODES.map((entry) => {
        const unavailable = entry.id === "turns" ? turnsUnavailable : null;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitemradio"
            aria-checked={mode === entry.id}
            // aria-disabled, not disabled: arrow keys skip a disabled item, so its reason would never be read out.
            aria-disabled={unavailable ? true : undefined}
            onClick={() => {
              if (!unavailable) onChoose(entry.id);
            }}
            className={cn(
              "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-menu-hover aria-disabled:cursor-default aria-disabled:hover:bg-transparent",
              mode === entry.id && "bg-menu-active",
            )}
          >
            <span className="min-w-0 flex-1">
              <span className={cn("block text-[14px] leading-[18px]", unavailable ? "text-ink-tertiary" : "text-ink")}>{t(entry.label)}</span>
              <span className="mt-0.5 block text-[12px] leading-[1.4] text-ink-secondary">
                {unavailable ? `${unavailable.label}. ${unavailable.reason}` : callModeHint(entry.id, { cloudHome, config })}
              </span>
            </span>
            {mode === entry.id && <Check size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}

export function CallOverlay({ bot }: { bot: Bot }) {
  const active = useOnCall() === bot.id;
  const media = useLiveMedia();
  const onLiveCall = media.botId === bot.id && isLiveCallRunning(media.phase);
  if (!active || onLiveCall) return null;
  // A new conversation is a new call's worth of history: switching conversations hangs up.
  return (
    <TurnsCallGuard name={bot.name} key={turnsCallKey(bot.id, bot.threadId)} id={bot.id} threadId={bot.threadId} messages={visibleMessages(bot)}>
      <Call bot={bot} />
    </TurnsCallGuard>
  );
}

const isSpokenReply = (message: Message): message is Message & { text: string } =>
  message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim());

function Call({ bot }: { bot: Bot }) {
  const config = useStoreSelector((state) => state.config);
  const dispatch = useStoreDispatch();
  // One bridge for the whole call: a voice change mid-call must not stop or hear through another.
  const [nativeDirect] = useState(() => globalThis.window?.ogb?.roomSpeech);
  const [bridge] = useState(() => nativeDirect ? undefined : speechBridge(config));
  /** The native direct mode reads a whole reply once it is saved; every other call reads it as it is written. */
  const [voice] = useState(() => nativeDirect ? null : new TurnsCallVoice(
    speaker, () => voiceOptions.current, () => alive.current && currentCall() === bot.id, () => settle.current(),
  ));
  const speech = useSpeech();
  const initialPhase: Phase = bot.busy && !nativeDirect ? "working" : "listening";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [heard, setHeard] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [noteFix, setNoteFix] = useState<{ note: string; key: KeyId } | null>(null);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const pushToTalk = usePushToTalk(bot.id, bridge, phase === "listening" && !muted, () => {
    setNote(t("call.turns.pushToTalkFailed"));
  });
  const level = useCallLevel(bridge, heard, phase === "listening" && !muted);

  const messages = visibleMessages(bot);
  const approval = pendingApprovals(messages)[0];
  const question = messages.find(
    (message) =>
      message.kind === "options" &&
      message.card?.requestId &&
      !message.card.tool &&
      !message.card.answered &&
      !message.card.dismissed,
  );

  const spokenIds = useRef<Set<string>>(new Set());
  const stoppedTurns = useRef(new Set<string>());
  const started = useRef(false);
  if (!started.current) {
    started.current = true;
    for (const m of messages) spokenIds.current.add(m.id);
  }

  const askedApproval = useRef<{
    requestId: string;
    routine: boolean;
    skill: boolean;
    submitted: boolean;
  } | null>(null);
  const askedQuestion = useRef<{ requestId: string; messageId: string } | null>(null);
  const phaseRef = useRef<Phase>(initialPhase);
  const alive = useRef(true);
  const sayGeneration = useRef(0);

  /** React state alone is too late: the helper can exit in the same tick as a final transcript or a mute. */
  const move = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (alive.current) setPhase(next);
  }, []);

  const endpointMs = useRef(callPauseMs(config?.tts?.callPauseMs));
  endpointMs.current = callPauseMs(config?.tts?.callPauseMs);

  // A pending conversation switch is a conversation change: hold the native microphone until it lands or fails.
  useRoomSpeech(nativeDirect, bot.id, bot.threadId, phase === "listening" && !muted && !bot.switchingTo, endpointMs, setNote, dispatch, true);
  const hush = useCallback(() => {
    void bridge?.speechStop();
  }, [bridge]);

  const listen = useCallback(() => {
    if (!alive.current || currentCall() !== bot.id) return;
    move("listening");
    setHeard("");
    setNote(null);
    if (mutedRef.current) return;
    void bridge?.speechStart({ endpointMs: endpointMs.current }).catch(() => {
      if (alive.current && currentCall() === bot.id) {
        setNote(t("call.turns.micFailed"));
      }
    });
  }, [bridge, bot.id, move]);

  const voiceOptions = useRef<TurnsVoiceOptions>({ botId: bot.id, voiceId: bot.voice, playbackRate: 1 });
  voiceOptions.current = { botId: bot.id, voiceId: bot.voice, playbackRate: bot.voicePlaybackRate ?? config?.tts?.playbackRate ?? 1, finalOnly: config?.tts?.speakOnlyFinal === true, busy: Boolean(bot.busy) };
  const busy = useRef(bot.busy);
  busy.current = bot.busy;
  const [askTurn, setAskTurn] = useState(0);
  const settle = useRef(() => {});
  settle.current = () => {
    if (!voice || !alive.current || currentCall() !== bot.id) return;
    const asking = askedApproval.current;
    const toAsk = Boolean((approval && approval.requestId !== asking?.requestId) || (question && question.card?.requestId !== askedQuestion.current?.requestId));
    if (toAsk && !voice.speaking) setAskTurn((turn) => turn + 1);
    const next = turnsPhase(phaseRef.current, {
      speaking: voice.speaking,
      writing: voice.writing,
      busy: Boolean(bot.busy || asking?.submitted),
      toAsk,
      asked: Boolean((asking && !asking.submitted) || askedQuestion.current),
    });
    if (next === phaseRef.current) return;
    const readingAnotherMessage = next === "listening" && speaker.isSpeaking();
    if (next === "listening" && !readingAnotherMessage) return listen();
    move(readingAnotherMessage ? "working" : next);
    hush();
  };
  const say = useCallback(
    async (text: string) => {
      if (!alive.current || currentCall() !== bot.id) return false;
      const mine = ++sayGeneration.current;
      // Move first: stopSpeech() closes asynchronously and must never observe an old "listening" phase and reopen the
      // mic.
      move("speaking");
      hush();
      await speaker.speak(text, voiceOptions.current);
      return alive.current && currentCall() === bot.id && sayGeneration.current === mine;
    },
    [bot.id, hush, move],
  );

  const sayThenListen = useCallback(
    async (text: string) => {
      if (voice) return voice.prompt(text);
      const stillMine = await say(text);
      if (stillMine && phaseRef.current === "speaking") listen();
    },
    [listen, say, voice],
  );

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sayGeneration.current += 1;
      voice?.end();
    };
  }, [bot.id, voice]);

  useEffect(() => {
    if (!voice) return;
    const read = () => {
      voice.streamed(liveReplies(bot.threadId), liveRepliesLost(bot.threadId));
      if (!busy.current) voice.turnOver();
    };
    const offReplies = onLiveReplies(bot.threadId, read);
    const offStop = onStopPressed((threadId) => { if (threadId === bot.threadId) voice.stopTurn(liveReplies(threadId)); });
    read();
    return () => { offReplies(); offStop(); };
  }, [bot.threadId, voice]);

  useEffect(() => {
    if (!bridge) return;
    const offTranscript = bridge.onSpeechTranscript((line) => {
      if (!alive.current || currentCall() !== bot.id || phaseRef.current !== "listening") return;
      if (line.error) {
        setNote(t("call.turns.dictationStopped"));
        return;
      }
      if (typeof line.text !== "string") return;
      setHeard(line.text);
      if (line.partial !== false) return;
      const said = line.text.trim();
      if (!said) return listen();

      const open = askedApproval.current;
      if (open) {
        if (open.submitted) {
          move("working");
          hush();
          return;
        }
        // English is read exactly as before; chineseConsent only adds the Chinese answers.
        const decision = YES.test(said) ? "allow" : NO.test(said) ? "deny" : chineseConsent(said);
        if (decision) {
          const allow = decision === "allow";
          if (allow && open.skill) {
            setHeard("");
            void sayThenListen("Open this chat to review the complete skill before approving it. You can say no now to deny it.");
            return;
          }
          // Stay claimed until the server's card patch arrives, or a render in that gap submits the same approval
          // again.
          open.submitted = true;
          move("working");
          hush();
          setHeard("");
          dispatch({
            type: "decideRequest",
            threadId: bot.threadId,
            requestId: open.requestId,
            behavior: allow ? "allow" : "deny",
            message: allow ? undefined : "Denied by the user, on a call.",
            onError: (error: string) => {
              const pending = askedApproval.current;
              if (
                !alive.current ||
                currentCall() !== bot.id ||
                pending?.requestId !== open.requestId ||
                !pending.submitted
              ) return;
              pending.submitted = false;
              const detail = error.trim().slice(0, 240);
              const decision = open.routine ? "routine decision" : "approval";
              void sayThenListen(
                `I couldn't save that ${decision}${detail ? `: ${detail}` : "."} Please try again.`,
              );
            },
          });
          return;
        }
        void sayThenListen("Sorry — is that a yes or a no?");
        return;
      }

      const openQuestion = askedQuestion.current;
      if (openQuestion) {
        askedQuestion.current = null;
        dispatch({ type: "answerCard", botId: bot.id, threadId: bot.threadId, messageId: openQuestion.messageId, answer: said });
        move("working");
        return;
      }

      move("sending");
      dispatch({ type: "send", botId: bot.id, text: said, threadId: bot.threadId });
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason, message }) => {
      if (!alive.current || currentCall() !== bot.id) return;
      if (code === 2) {
        setNote(t("call.turns.needsDictation"));
        return;
      }
      if (code === 1) {
        const said = message ?? t(callSpeechEndNote(reason));
        const key = callSpeechEndFix(reason);
        setNote(said);
        setNoteFix(key && { note: said, key });
        return;
      }
      if (phaseRef.current === "listening") listen();
    });
    if (bot.busy && !approval && !question) move("working");
    else listen();
    return () => {
      offTranscript();
      offEnd();
      void bridge.speechStop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, bot.threadId, bridge, dispatch, hush, listen, move, sayThenListen]);

  useEffect(() => {
    // The card may be resolved elsewhere (the approval UI, another client) while this call is open.
    let resumeAfterRoutine = false;
    if (askedApproval.current && approval?.requestId !== askedApproval.current.requestId) {
      resumeAfterRoutine = askedApproval.current.routine && askedApproval.current.submitted;
      askedApproval.current = null;
    }
    if (askedQuestion.current && question?.card?.requestId !== askedQuestion.current.requestId) {
      askedQuestion.current = null;
    }
    if (!nativeDirect && !approval && !question && bot.busy && phaseRef.current === "listening") {
      move("working");
      hush();
    }
    if (resumeAfterRoutine && !approval && !question && !bot.busy) {
      if (voice) settle.current();
      else listen();
      return;
    }
    // Nothing may reopen capture or narrate new work while the server is
    // durably settling this exact decision.
    if (askedApproval.current?.submitted) return;
    if (voice) {
      const news = newSince(messages, spokenIds.current);
      const newest = news.findLast(isSpokenReply);
      voice.together(() => {
        for (const message of news) {
          spokenIds.current.add(message.id);
          if (message.role === "bot" && message.kind === "text") {
            const current = message === newest || (message.turnId !== undefined && message.turnId === newest?.turnId);
            voice.message({ ...message, text: current ? message.text ?? "" : "" });
          } else if (message.kind === "activity" && message.tool) {
            if (isStoppedTurnName(message.tool.name)) voice.stopTurn(liveReplies(bot.threadId), message.turnId);
            else if (message.tool.spoken && phaseRef.current !== "listening") voice.line(message.tool.spoken, message.turnId);
          }
        }
      });
    }
    if (approval && askedApproval.current?.requestId !== approval.requestId && phaseRef.current !== "speaking") {
      askedApproval.current = {
        requestId: approval.requestId,
        routine: isRoutineApproval(approval),
        skill: isSkillApproval(approval),
        submitted: false,
      };
      spokenIds.current.add(approval.message.id);
      const skillPrompt = approval.message.card?.skillRequest?.action === "update"
        ? `${bot.name} wants to update a learned skill. Open this chat to review the complete skill before replacing the current version. You can say no to deny it.`
        : `${bot.name} wants to enable a new learned skill. Open this chat to review the complete skill before enabling it. You can say no to deny it.`;
      void sayThenListen(isSkillApproval(approval) && !titledCard(approval.message.card) ? skillPrompt : spokenApprovalPrompt(approval, bot.name));
      return;
    }
    if (
      question?.card?.requestId &&
      askedQuestion.current?.requestId !== question.card.requestId &&
      phaseRef.current !== "speaking"
    ) {
      askedQuestion.current = { requestId: question.card.requestId, messageId: question.id };
      spokenIds.current.add(question.id);
      const detail = question.card.subtitle.trim();
      const choices = question.card.options.length
        ? ` The options are ${question.card.options.join(", ")}.`
        : "";
      void sayThenListen(`${bot.name} asks: ${detail}${/[.!?]$/.test(detail) ? "" : "."}${choices}`);
      return;
    }
    if (voice) return;
    const fresh = newSince(messages, spokenIds.current);
    if (!fresh.length) return;
    if (config?.tts?.speakOnlyFinal) {
      const plan = planFinalOnlySpeech(fresh, Boolean(bot.busy), stoppedTurns.current);
      for (const id of plan.seen) spokenIds.current.add(id);
      if (plan.speak) void sayThenListen(plan.speak);
      return;
    }
    const reply = fresh.findLast(isSpokenReply);
    const chip = [...fresh].reverse().find((m) => m.kind === "activity" && m.tool?.spoken);
    for (const m of fresh) spokenIds.current.add(m.id);

    if (reply?.text) {
      void sayThenListen(reply.text);
    } else if (chip?.tool?.spoken && phase === "working") {
      void say(chip.tool.spoken).then((stillMine) => {
        if (stillMine && phaseRef.current === "speaking") move("working");
      });
    }
  }, [messages, approval, question, phase, askTurn, nativeDirect, bot.busy, bot.name, bot.threadId, hush, listen, move, say, sayThenListen, voice, config?.tts?.speakOnlyFinal]);

  useEffect(() => {
    if (!voice) return;
    voice.syncFinalOnly();
    if (!bot.busy) voice.turnOver();
  }, [voice, bot.busy, config?.tts?.speakOnlyFinal]);
  useEffect(() => settle.current(), [bot.busy, speech.status]);

  const stopReading = useCallback(() => {
    sayGeneration.current += 1;
    speaker.stop();
    if (!voice) return listen();
    voice.silence(!busy.current);
    settle.current();
  }, [listen, voice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = callKey(e);
      if (key === "hang-up") {
        e.preventDefault();
        endCall(bot.id);
      } else if (key === "stop-reading" && (speaker.isSpeaking() || voice?.speaking || (voice?.writing && !busy.current))) {
        e.preventDefault();
        stopReading();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bot.id, stopReading, voice]);

  const toggleMute = () => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      hush();
      setHeard("");
    } else if (phaseRef.current === "listening") {
      listen();
    }
  };

  const mascotState =
    phase === "listening" ? "listening" : phase === "speaking" ? "sending" : phase === "sending" ? "thinking" : "working";
  const status =
    phase === "listening"
      ? muted
        ? t("call.turns.muted")
        : pushToTalk
          ? t("call.turns.pushToTalk")
          : t("call.turns.listening")
      : phase === "sending"
        ? t("call.turns.oneMoment")
        : phase === "speaking"
          ? t("call.turns.speaking")
          : t("chat.activity.working");
  const prompt = muted ? "" : pushToTalk ? t("call.turns.releaseToSend", { keys: pushToTalkKeys() }) : t("call.turns.saySomething");
  const words = phase === "listening" ? heard || prompt : speech.caption ?? "";

  return (
    <TurnsCallBar
      callId={bot.id}
      label={t("call.turns.with", { name: bot.name })}
      keysHint={nativeDirect ? t("call.live.hangUp") : t("call.turns.keysHint", { keys: pushToTalkKeys() })}
      avatar={<BotAvatar bot={bot} state={mascotState} size={24} />}
      name={bot.name}
      phase={phase}
      status={status}
      words={words}
      wordsQuiet={phase === "listening" && !heard}
      level={level}
      muted={muted}
      reading={speaker.isSpeaking()}
      note={note}
      noteFix={noteFix?.note === note ? noteFix.key : null}
      error={speech.error}
      onMute={toggleMute}
      onEnd={() => endCall(bot.id)}
      onStopReading={stopReading}
      onRetry={listen}
    />
  );
}
