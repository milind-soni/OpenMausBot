import { groupDisplayName } from "@/lib/group-name";
// Half-duplex like CallView, except a meeting on a Mac that can take the bots' voices out of the microphone: there one
// session listens throughout, and the person talks over a bot to cut it off. Replies are queued so a fast second member
// never cuts off the first. Any meeting keeps the microphone open while the team decides who answers: what the person
// adds before anyone speaks goes with their line.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRoomSpeech } from "@/lib/use-room-speech";

import { callKey, callThread, currentCall, deferCallCleanup, endCall, newSince } from "@/lib/call";
import { useCallLevel } from "@/lib/call-level";
import { answerMeetingBlocker, meetingHearing, meetingOpenItems, openMeeting, spokenReply } from "@/lib/meeting";
import { roomThreadQueue, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { normalizeState } from "@/lib/mascot";
import { echoes, followReading } from "@/lib/talk-over";
import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import { pushToTalkKeys, usePushToTalk } from "@/lib/push-to-talk";
import type { Bot, Group, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";
import { chosenMicrophone } from "@/lib/microphone";
import { callSpeechEndFix, callSpeechEndNote, onHelper, speechBridge } from "@/lib/speech";
import { callPauseMs } from "../../shared/live-call";
import { isRoutineApproval, isSkillApproval, pendingApprovals, spokenApprovalPrompt } from "./PendingApproval";
import { titledCard } from "./ApprovalCard";
import { spokenConsent } from "../../shared/call-consent";
import { MeetingSeats } from "./MeetingSeats";
import { MeetingStage } from "./MeetingStage";
import { MeetingBlockers } from "./MeetingBlockers";
import type { MeetingCutOff } from "../../shared/meeting-cut-off";
import type { MeetingBlockerAction } from "../../shared/wire";
import { TurnsCallGuard } from "./TurnsCallGuard";
import { TurnsCallBar } from "./TurnsCallBar";
import type { KeyId } from "./keys/key-catalog";

type Phase = "listening" | "sending" | "working" | "speaking";

/** What the recognizer sends; `voice` and `sustained` come only from a session that also listens while a bot speaks. */
type HeardLine = { text?: string; partial?: boolean; error?: string; voice?: boolean; sustained?: boolean };

/** A sound over a bot holds its voice at most this long while no words come of it. */
const HOLD_MS = 4_000;
const RECENT_MS = 60_000;
/** After this many sounds that were no words within a minute, only words stop a bot; after this many sound device
 * changes, the call goes on half-duplex. */
const FALSE_STOPS = 3;
/** Ends that say why no microphone works here, whatever the session. */
const NO_MICROPHONE = new Set(["speech-not-authorized", "dictation-disabled", "speech-unavailable", "speech-language-missing", "helper-build-failed", "microphone-choice"]);
function recent(times: number[]): number[] {
  const now = Date.now();
  return [...times.filter((at) => now - at < RECENT_MS), now];
}

function withoutFirst(ids: string[], id: string): string[] {
  const at = ids.indexOf(id);
  return at === -1 ? ids : ids.toSpliced(at, 1);
}

/** A reply the call reads aloud: a turn's final answer, never what a bot says on the way there. */
const finalAnswer = (message: Message) =>
  message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim()) && (message.turnTerminal === true || !message.turnId);

function questionIn(messages: Message[]): Message | undefined {
  return messages.find(
    (message) =>
      message.kind === "options" &&
      message.card?.requestId &&
      !message.card.tool &&
      !message.card.answered &&
      !message.card.dismissed,
  );
}

type GroupCallProps = { group: Group; members: Bot[] };

export default function GroupCall(props: GroupCallProps) {
  const { group } = props;
  return (
    <TurnsCallGuard name={groupDisplayName(group)} room={group} id={group.id} threadId={group.threadId} messages={group.messages}>
      <ActiveGroupCall {...props} />
    </TurnsCallGuard>
  );
}

function ActiveGroupCall({ group, members }: GroupCallProps) {
  const config = useStoreSelector((state) => state.config);
  const dispatch = useStoreDispatch();
  const [meeting] = useState(() => {
    const held = openMeeting();
    return held?.groupId === group.id && held.threadId === group.threadId ? held : null;
  });
  const [expanded, setExpanded] = useState(Boolean(meeting));
  const [startedAt] = useState(Date.now);
  const [captions, setCaptions] = useState(true);
  const [readingText, setReadingText] = useState("");
  const ownsCall = useCallback(() => currentCall() === group.id && (!meeting || callThread() === meeting.threadId), [group.id, meeting]);
  const threadBusy = roomThreadWorking(group, group.threadId);
  const workingId = roomThreadSpeakerId(group, group.threadId);
  // One bridge for the whole call: a voice change mid-call must not stop or hear through another.
  const [nativeRoom] = useState(() => globalThis.window?.ogb?.roomSpeech);
  const [bridge] = useState(() => nativeRoom ? undefined : speechBridge(config));
  const speech = useSpeech();
  const initialPhase: Phase = threadBusy ? "working" : "listening";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [heard, setHeard] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [noteFix, setNoteFix] = useState<{ note: string; key: KeyId } | null>(null);
  const [speakingMemberId, setSpeakingMemberId] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const micFailed = useRef(false);
  const [toRead, setToRead] = useState<string[]>([]);
  const [hasSomething, setHasSomething] = useState<string[]>([]);
  const mutedRef = useRef(false);
  /** The microphone is a session that also listens while a bot speaks. */
  const session = useRef(false);
  const pushToTalk = usePushToTalk(group.id, bridge, phase === "listening" && !muted && !note, () => {
    setNote(t("call.turns.pushToTalkFailed"));
  });
  useEffect(() => { if (pushToTalk) session.current = false; }, [pushToTalk]);
  const level = useCallLevel(bridge, heard, phase === "listening" && !muted && !note);

  const messages = group.messages;
  const approval = pendingApprovals(messages)[0];
  const question = questionIn(messages);
  const [dismissed, setDismissed] = useState<string>();
  const [sendingChoice, setSendingChoice] = useState<string>();
  const [failedChoice, setFailedChoice] = useState<string>();
  const choiceInFlight = useRef<string | null>(null);
  const blockerMessage = meeting && !approval && !question ? messages.findLast(message => message.meetingBlockers) : undefined;
  const view = blockerMessage?.meetingBlockers;
  const currentToken = useRef(view?.token);
  currentToken.current = view?.token;
  const showReview = view && !view.current && messages.findLast(m =>
    m.kind === "text" && (!view.continuing || m.role === "user" || m.meetingBlockers)) === blockerMessage;
  const blockers = view?.total && dismissed !== view.token && (view.current || showReview) ? view : undefined;
  const blockerTarget = useRef<string | undefined>(undefined);
  blockerTarget.current = blockers?.current ? blockerMessage?.id : undefined;
  const membersRef = useRef(members);
  const busyRef = useRef(threadBusy);
  membersRef.current = members;
  busyRef.current = threadBusy;

  const spokenIds = useRef<Set<string>>(new Set());
  const started = useRef(false);
  if (!started.current) {
    started.current = true;
    for (const message of messages) spokenIds.current.add(message.id);
  }

  const askedApproval = useRef<{
    requestId: string;
    member?: Bot;
    routine: boolean;
    skill: boolean;
    submitted: boolean;
    /** Its prompt was read to the end: only then is a yes or no taken as its answer. */
    armed: boolean;
  } | null>(null);
  const askedQuestion = useRef<{ requestId: string; member?: Bot } | null>(null);
  const openQuestionId = useRef(question?.card?.requestId);
  openQuestionId.current = question?.card?.requestId;
  /** A request whose reading was stopped, or talked over: asked again once the person's next line is sent. */
  const deferred = useRef<string | null>(null);
  const [reask, setReask] = useState(0);
  const phaseRef = useRef<Phase>(initialPhase);
  const alive = useRef(true);
  const sayGeneration = useRef(0);
  const queueGeneration = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const queuedJobs = useRef(new Set<number>());
  const nextJobId = useRef(0);
  const listenWhenDrained = useRef(false);
  const listenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const allowBargeIn = useRef(false);
  const micLive = useRef(false);
  const micStartedAt = useRef(0);
  const micGeneration = useRef(0);
  const partial = useRef<{ done: Promise<void>; release: () => void; target?: string } | null>(null);
  const finishPartial = useCallback(() => {
    partial.current?.release();
    partial.current = null;
  }, []);
  /** A meeting line is sent and nobody has answered: the microphone stays open for the rest of the thought. */
  const through = useRef(false);
  const resumeThrough = useRef(false);

  const [talkOver, setTalkOver] = useState(() => Boolean(meeting && window.ogb?.speechTurn && onHelper(bridge)));
  const talkOverRef = useRef(talkOver);
  /** A bot's voice is held because someone is heard over it. `sustained`: they went on once it was silent. */
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; sustained: boolean } | null>(null);
  const falseStops = useRef<number[]>([]);
  const wordsOnly = useRef(false);
  const deviceChanges = useRef<number[]>([]);
  const reading = useRef<{ id?: string; line: ReturnType<typeof followReading> } | null>(null);
  const unread = useRef<string[]>([]);
  /** What the person did not hear; goes with their next line. */
  const cut = useRef<MeetingCutOff | null>(null);

  const move = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (alive.current) setPhase(next);
  }, []);

  const pauseMs = config?.tts?.callPauseMs;
  const nativeMeeting = meeting && onHelper(bridge) && window.ogb?.platform === "darwin";
  const adaptive = nativeMeeting && pauseMs === undefined && !approval && !question;
  const meetingPause = blockers?.current ? "decision" : "conversation";
  const micOptions = {
    endpointMs: callPauseMs(pauseMs ?? (meeting ? 2200 : undefined)),
    ...(adaptive ? { meetingPause } as const : {}),
  };
  const micOptionsRef = useRef(micOptions);
  micOptionsRef.current = micOptions;

  const endpointMs = useRef(micOptions.endpointMs);
  endpointMs.current = micOptions.endpointMs;
  useRoomSpeech(nativeRoom, group.id, group.threadId, phase === "listening" && !muted, endpointMs, setNote, dispatch, false, meeting?.id);

  const hush = useCallback(() => {
    finishPartial();
    micGeneration.current++;
    micLive.current = false;
    through.current = false;
    session.current = false;
    if (ownsCall()) void bridge?.speechStop();
  }, [bridge, finishPartial, ownsCall]);

  const stopDictation = useCallback((reason: string, key?: KeyId | null) => {
    micFailed.current = true;
    hush();
    setHeard("");
    setNote(reason);
    setNoteFix(key ? { note: reason, key } : null);
  }, [hush]);

  /** `playing`: a bot is about to speak, so only someone talking over it is listened for. */
  const openMic = useCallback((playing = false) => {
    const generation = ++micGeneration.current;
    micLive.current = !playing;
    micStartedAt.current = Date.now();
    const stale = () => !alive.current || !ownsCall() || mutedRef.current || generation !== micGeneration.current;
    const start = () => {
      session.current = talkOverRef.current;
      void bridge?.speechStart({
        ...micOptionsRef.current, ...(session.current ? { talkOver: true, playing } : {}),
        ...(meeting ? { meetingNames: membersRef.current.map(m => m.name) } : {}),
      }).catch(() => { if (!stale()) stopDictation(t("call.turns.micFailed")); });
    };
    // A running session hears the default microphone: once another is chosen, a new start refuses and says why.
    if (!session.current || chosenMicrophone()) return start();
    void window.ogb!.speechTurn!({ playing, meetingPause: micOptionsRef.current.meetingPause }).catch(() => false)
      .then((live) => { if (!live && !stale()) start(); });
  }, [bridge, meeting, stopDictation, ownsCall]);

  const letGo = useCallback(() => {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  }, []);

  /** The sound over the bot was no one speaking: its voice goes on where it was held. */
  const resumeReading = useCallback(() => {
    if (!hold.current) return;
    letGo();
    falseStops.current = recent(falseStops.current);
    if (falseStops.current.length >= FALSE_STOPS) wordsOnly.current = true;
    openMic(true);
    speaker.resume();
  }, [letGo, openMic]);

  const listen = useCallback(() => {
    if (!alive.current || !ownsCall()) return;
    move("listening");
    resumeThrough.current = false;
    setSpeakingMemberId(null);
    setReadingText("");
    if (micFailed.current) return;
    if (through.current && micLive.current) {
      through.current = false;
      return;
    }
    through.current = false;
    setHeard("");
    setNote(null);
    if (mutedRef.current) return;
    openMic();
  }, [ownsCall, move, openMic]);

  const keepListening = useCallback(() => {
    if (!alive.current || !ownsCall() || mutedRef.current || !bridge || micFailed.current) return;
    through.current = true;
    setHeard("");
    openMic();
  }, [bridge, ownsCall, openMic]);

  const scheduleListen = useCallback(
    (force = false, delay = 140) => {
      if (listenTimer.current) clearTimeout(listenTimer.current);
      listenTimer.current = setTimeout(() => {
        listenTimer.current = null;
        if (!alive.current || !ownsCall() || queuedJobs.current.size || partial.current) return;
        if (force || allowBargeIn.current || !busyRef.current) {
          if (through.current && micLive.current && phaseRef.current === "sending") move("listening");
          else listen();
        } else if (talkOverRef.current && phaseRef.current === "working" && !askedApproval.current?.submitted) keepListening();
      }, delay);
    },
    [ownsCall, listen, keepListening, move],
  );

  const defaultPlaybackRate = useRef(config?.tts?.playbackRate ?? 1);
  defaultPlaybackRate.current = config?.tts?.playbackRate ?? 1;
  const say = useCallback(
    async (text: string, member?: Bot, id?: string) => {
      if (!alive.current || !ownsCall()) return false;
      const mine = ++sayGeneration.current;
      resumeThrough.current = false;
      move("speaking");
      setSpeakingMemberId(member?.id ?? null);
      setReadingText(text);
      reading.current = { id, line: followReading(text) };
      cut.current = null;
      if (talkOverRef.current && !mutedRef.current && !micFailed.current) {
        finishPartial();
        through.current = false;
        openMic(true);
      } else hush();
      let played = true;
      await speaker.speak(text, {
        botId: member?.id, voiceId: member?.voice, playbackRate: member?.voicePlaybackRate ?? defaultPlaybackRate.current, followCaptions: !!meeting,
        onError: () => { played = false; },
      });
      if (!alive.current || !ownsCall() || sayGeneration.current !== mine) return false;
      return played ? "played" : "failed";
    },
    [ownsCall, hush, move, meeting, finishPartial, openMic],
  );

  const enqueueSpeech = useCallback(
    (text: string, member?: Bot, answerAfter = false, read?: (played: boolean) => void, id?: string) => {
      const generation = queueGeneration.current;
      const jobId = ++nextJobId.current;
      queuedJobs.current.add(jobId);
      if (answerAfter) listenWhenDrained.current = true;
      if (member) setToRead((ids) => [...ids, member.id]);
      if (id) unread.current.push(id);
      queue.current = queue.current
        .catch(() => {})
        .then(async () => {
          while (partial.current && generation === queueGeneration.current) await partial.current.done;
          if (generation !== queueGeneration.current) return;
          if (member) setToRead((ids) => withoutFirst(ids, member.id));
          const said = await say(text, member, id);
          if (!said) return;
          unread.current = unread.current.filter((one) => one !== id);
          reading.current = null;
          read?.(said === "played");
        })
        .finally(() => {
          if (generation !== queueGeneration.current) return;
          queuedJobs.current.delete(jobId);
          if (queuedJobs.current.size) return;
          setSpeakingMemberId(null);
          setReadingText("");
          const force = listenWhenDrained.current;
          listenWhenDrained.current = false;
          if (!force && busyRef.current) move("working");
          scheduleListen(force);
        });
    },
    [say, scheduleListen, move],
  );

  const clearSpeech = useCallback(() => {
    if (listenTimer.current) clearTimeout(listenTimer.current);
    queueGeneration.current += 1;
    queue.current = Promise.resolve();
    queuedJobs.current.clear();
    listenWhenDrained.current = false;
    sayGeneration.current += 1;
    letGo();
    reading.current = null;
    unread.current = [];
    speaker.stop();
    setSpeakingMemberId(null);
    setReadingText("");
    setToRead([]);
  }, [letGo]);

  const choose = (action: MeetingBlockerAction) => {
    if (!meeting || !ownsCall() || !blockers || choiceInFlight.current === blockers.token) return;
    const token = blockers.token;
    choiceInFlight.current = token;
    resumeThrough.current = false;
    setSendingChoice(token);
    setFailedChoice(undefined);
    clearSpeech();
    allowBargeIn.current = false;
    move("sending");
    hush();
    setHeard("");
    const stillWaiting = () => alive.current && ownsCall() && choiceInFlight.current === token && currentToken.current === token;
    void answerMeetingBlocker(meeting, token, action).then(confirmed => {
      if (!stillWaiting()) return;
      for (const message of confirmed) dispatch({ type: "messageAdded", threadId: meeting.threadId, message });
    }, () => {
      if (!stillWaiting()) return;
      choiceInFlight.current = null;
      setSendingChoice(undefined);
      setFailedChoice(token);
      scheduleListen(true);
    });
  };

  /** Ends the reading for the person's own words; a request that was being read is asked again after them. */
  const takeFloor = useCallback(() => {
    const at = reading.current;
    at?.line.reached(speaker.state.caption);
    const unheard = [...cut.current?.unheard ?? [], ...unread.current.filter((id) => id !== at?.id)];
    cut.current = !meeting || (!at?.id && !unheard.length) ? null
      : { ...(at?.id ? { messageId: at.id, heard: at.line.heard() } : {}), unheard };
    clearSpeech();
    allowBargeIn.current = true;
    const asked = askedApproval.current;
    if (asked && !asked.submitted) {
      deferred.current = asked.requestId;
      askedApproval.current = null;
    }
    if (askedQuestion.current) {
      deferred.current = askedQuestion.current.requestId;
      askedQuestion.current = null;
    }
  }, [clearSpeech, meeting]);

  const interruptSpeech = useCallback(() => {
    const wasBusy = busyRef.current;
    takeFloor();
    if (wasBusy) dispatch({ type: "interruptGroup", groupId: group.id, threadId: group.threadId });
    listen();
  }, [takeFloor, dispatch, group.id, group.threadId, listen]);

  /** A sign from the microphone while a bot speaks: hold its voice at once, and see whether words follow. */
  const heardVoice = useCallback((line: HeardLine) => {
    if (phaseRef.current !== "speaking") return;
    if (!line.voice) return resumeReading();
    if (line.sustained) {
      if (hold.current) hold.current.sustained = true;
      return;
    }
    if (hold.current || wordsOnly.current) return;
    hold.current = { sustained: false, timer: setTimeout(resumeReading, HOLD_MS) };
    speaker.pause();
    openMic();
    micLive.current = false;
  }, [openMic, resumeReading]);

  /** Whether words caught while a bot speaks are the person's: then the floor is theirs. */
  const spokenOver = useCallback((line: HeardLine) => {
    const said = line.text?.trim();
    if (said && (hold.current?.sustained || !echoes(said, speaker.state.caption))) {
      takeFloor();
      openMic();
      move("listening");
      return true;
    }
    if (line.partial === false) resumeReading();
    return false;
  }, [move, openMic, resumeReading, takeFloor]);

  /** The session that hears over the bots ended by itself. Another one follows a new sound device; otherwise the call
   * goes on listening between the bots' lines. */
  const sessionLost = useCallback((reason: string | undefined) => {
    session.current = false;
    if (reason === "audio-changed") deviceChanges.current = recent(deviceChanges.current);
    if (reason !== "audio-changed" || deviceChanges.current.length > FALSE_STOPS) {
      talkOverRef.current = false;
      setTalkOver(false);
    }
    if (phaseRef.current === "speaking") {
      letGo();
      speaker.resume();
      if (talkOverRef.current) openMic(true);
      return;
    }
    if (!micLive.current) return;
    finishPartial();
    micLive.current = false;
    if (through.current) keepListening();
    else listen();
  }, [finishPartial, keepListening, letGo, listen, openMic]);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      letGo();
      finishPartial();
      micGeneration.current++;
      queueGeneration.current += 1;
      sayGeneration.current += 1;
      if (listenTimer.current) clearTimeout(listenTimer.current);
      deferCallCleanup(group.id, () => alive.current || !ownsCall());
    };
  }, [group.id, finishPartial, letGo, ownsCall]);

  useEffect(() => speaker.subscribe(({ caption }) => reading.current?.line.reached(caption)), []);

  useEffect(() => {
    if (!bridge) return;
    const offTranscript = bridge.onSpeechTranscript((line: HeardLine) => {
      if (session.current) {
        if (!alive.current || !ownsCall() || mutedRef.current || line.error) return;
        if (line.voice !== undefined) return heardVoice(line);
        if (phaseRef.current === "speaking" && (typeof line.text !== "string" || !spokenOver(line))) return;
      }
      const thinking = through.current && (phaseRef.current === "sending" || phaseRef.current === "working");
      if (!alive.current || !ownsCall() || mutedRef.current || !micLive.current || (phaseRef.current !== "listening" && !thinking)) return;
      if (line.error) {
        stopDictation(t("call.turns.dictationStopped"));
        return;
      }
      if (typeof line.text !== "string") return;
      if (meeting && line.text.trim()) {
        if (line.partial !== false) {
          meetingHearing(meeting, !partial.current);
          if (!partial.current) {
            const { promise, resolve } = Promise.withResolvers<void>();
            partial.current = { done: promise, release: resolve, target: blockerTarget.current };
          }
        }
        if (thinking) move("listening");
      }
      setHeard(line.text);
      if (line.partial !== false) return;
      const target = partial.current ? partial.current.target : blockerTarget.current;
      finishPartial();
      micLive.current = false;
      const said = line.text.trim();
      if (!said) return thinking ? keepListening() : listen();

      const openApproval = askedApproval.current;
      if (openApproval?.submitted) {
        move("working");
        hush();
        return;
      }
      // The whole line must be the answer, and only once its request was read to the end: "Okay, tell me one by one" is
      // an ordinary line.
      const decision = openApproval?.armed ? spokenConsent(said, "live") : null;
      if (openApproval && decision) {
        const allow = decision === "allow";
        if (allow && openApproval.skill) {
          setHeard("");
          enqueueSpeech(
            "Open the group thread to review the complete skill before approving it. You can say no now to deny it.",
            openApproval.member,
            true,
          );
          return;
        }
        // In flight until its server patch arrives, so a slow response cannot reopen the microphone and submit it
        // twice.
        openApproval.submitted = true;
        allowBargeIn.current = false;
        move("working");
        hush();
        setHeard("");
        dispatch({
          type: "decideRequest",
          threadId: group.threadId,
          requestId: openApproval.requestId,
          behavior: allow ? "allow" : "deny",
          message: allow ? undefined : "Denied by the user, on a group call.",
          onError: (error: string) => {
            const pending = askedApproval.current;
            if (
              !alive.current ||
              !ownsCall() ||
              pending?.requestId !== openApproval.requestId ||
              !pending.submitted
            ) return;
            pending.submitted = false;
            const detail = error.trim().slice(0, 240);
            const decision = openApproval.routine ? "routine decision" : "approval";
            enqueueSpeech(
              `I couldn't save that ${decision}${detail ? `: ${detail}` : "."} Please try again.`,
              openApproval.member,
              true,
            );
          },
        });
        return;
      }
      if (openApproval) {
        deferred.current = openApproval.requestId;
        askedApproval.current = null;
      }

      const openQuestion = askedQuestion.current;
      if (openQuestion) {
        askedQuestion.current = null;
        allowBargeIn.current = false;
        dispatch({
          type: "decideRequest",
          threadId: group.threadId,
          requestId: openQuestion.requestId,
          behavior: "answer",
          message: said,
          onError: (error: string) => {
            if (!alive.current || !ownsCall()) return;
            // Another question may be open by now: that one is not to be answered with this one's repeat.
            if ((askedQuestion.current?.requestId ?? openQuestionId.current) !== openQuestion.requestId) return;
            askedQuestion.current = openQuestion;
            const detail = error.trim().slice(0, 240);
            enqueueSpeech(`I couldn't send that answer${detail ? `: ${detail}` : "."} Please say it again.`, openQuestion.member, true);
          },
        });
        move("working");
        return;
      }

      allowBargeIn.current = false;
      move(busyRef.current ? "working" : "sending");
      dispatch({
        type: "sendGroup", groupId: group.id, text: said, threadId: group.threadId, ...(meeting ? { meetingId: meeting.id } : {}),
        ...(target ? { replyToId: target } : {}),
        ...(cut.current ? { cutOff: cut.current } : {}),
        onError: () => { if (alive.current && ownsCall()) scheduleListen(true); },
      });
      cut.current = null;
      if (deferred.current) {
        deferred.current = null;
        setReask((count) => count + 1);
      }
      if (meeting) keepListening();
      scheduleListen(false, 600);
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason, message }) => {
      if (!alive.current || !ownsCall() || mutedRef.current) return;
      if (session.current && code === 1) {
        if (!NO_MICROPHONE.has(reason ?? "")) return sessionLost(reason);
        // Said at once, over a bot's voice too: the call would otherwise look as if it still listened.
        letGo();
        speaker.resume();
        stopDictation(message ?? t(callSpeechEndNote(reason)), callSpeechEndFix(reason));
        return;
      }
      if (code !== 0) session.current = false;
      if (!micLive.current) return;
      // The end of the session a newer one replaced can still be on its way here.
      if (code === 0 && micLive.current && Date.now() - micStartedAt.current < 400) return;
      finishPartial();
      micLive.current = false;
      if (code === 2) {
        stopDictation(t("call.turns.needsDictation"));
        return;
      }
      if (code === 1) {
        stopDictation(message ?? t(callSpeechEndNote(reason)), callSpeechEndFix(reason));
        return;
      }
      if (queuedJobs.current.size) return;
      if (phaseRef.current === "listening") listen();
      else if (through.current) keepListening();
    });
    if (busyRef.current && !approval && !question) move("working");
    else listen();
    return () => {
      offTranscript();
      offEnd();
      if (ownsCall()) void bridge.speechStop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, dispatch, enqueueSpeech, finishPartial, group.id, group.threadId, heardVoice, hush, keepListening, letGo, listen, meeting, move, ownsCall, scheduleListen, sessionLost, spokenOver, stopDictation]);

  useEffect(() => {
    let resumeAfterRoutine = false;
    if (askedApproval.current && approval?.requestId !== askedApproval.current.requestId) {
      resumeAfterRoutine = askedApproval.current.routine && askedApproval.current.submitted;
      askedApproval.current = null;
    }
    if (askedQuestion.current && question?.card?.requestId !== askedQuestion.current.requestId) {
      askedQuestion.current = null;
    }

    if (resumeAfterRoutine && !approval && !question && !threadBusy) {
      scheduleListen(true);
      return;
    }
    // Voice queue and microphone stay closed until this exact decision settles or its request errors.
    if (askedApproval.current?.submitted) return;

    if (approval && askedApproval.current?.requestId !== approval.requestId && deferred.current !== approval.requestId) {
      const member = members.find((candidate) => candidate.id === approval.message.from?.botId);
      const asked = {
        requestId: approval.requestId,
        member,
        routine: isRoutineApproval(approval),
        skill: isSkillApproval(approval),
        submitted: false,
        armed: false,
      };
      askedApproval.current = asked;
      spokenIds.current.add(approval.message.id);
      const name = member?.name ?? approval.message.from?.name ?? "A group member";
      const skillPrompt = approval.message.card?.skillRequest?.action === "update"
        ? `${name} wants to update a learned skill. Open the group thread to review the complete skill before replacing the current version. You can say no to deny it.`
        : `${name} wants to enable a new learned skill. Open the group thread to review the complete skill before enabling it. You can say no to deny it.`;
      enqueueSpeech(isSkillApproval(approval) && !titledCard(approval.message.card) ? skillPrompt : spokenApprovalPrompt(approval, name), member, true, (played) => {
        if (askedApproval.current !== asked) return;
        if (played) {
          asked.armed = true;
          return;
        }
        // Nobody heard it, so no "yes" can be meant for it. It is asked again after the person's next line.
        deferred.current = asked.requestId;
        askedApproval.current = null;
      });
    }

    if (!askedApproval.current && question?.card?.requestId && askedQuestion.current?.requestId !== question.card.requestId && deferred.current !== question.card.requestId) {
      const member = members.find((candidate) => candidate.id === question.from?.botId);
      askedQuestion.current = { requestId: question.card.requestId, member };
      spokenIds.current.add(question.id);
      const name = member?.name ?? question.from?.name ?? "A group member";
      const detail = question.card.subtitle.trim();
      const choices = question.card.options.length
        ? " The options are " + question.card.options.join(", ") + "."
        : "";
      enqueueSpeech(
        name + " asks: " + detail + (/[.!?]$/.test(detail) ? "" : ".") + choices,
        member,
        true,
      );
    }

    const fresh = newSince(messages, spokenIds.current);
    if (!fresh.length) return;
    // A bot's text that is not yet its turn's final answer stays unread: the turn's end marks the one to read.
    for (const message of fresh) if (!(message.role === "bot" && message.kind === "text" && !finalAnswer(message))) spokenIds.current.add(message.id);

    const replies = fresh.filter(finalAnswer);
    for (const reply of replies) {
      // Written for the line before the one the person is saying now: they are past it.
      if (cut.current && partial.current && !reply.turnId) {
        cut.current.unheard.push(reply.id);
        continue;
      }
      const member = members.find((candidate) => candidate.id === reply.from?.botId);
      const name = member?.name ?? reply.from?.name ?? t("call.group.member");
      enqueueSpeech(spokenReply(reply.text!, name, reply.meetingBlockers), member, false, undefined, reply.id);
    }
    if (!meeting && !replies.length) {
      const chip = [...fresh].reverse().find((message) => message.kind === "activity" && message.tool?.spoken);
      if (chip?.tool?.spoken) {
        const member = members.find((candidate) => candidate.id === chip.from?.botId);
        enqueueSpeech(chip.tool.spoken, member);
      }
    }
  }, [approval, enqueueSpeech, meeting, members, messages, question, reask, scheduleListen, threadBusy]);

  useEffect(() => {
    busyRef.current = threadBusy;
    if (threadBusy) {
      if (partial.current) return;
      if (through.current) {
        if (phaseRef.current === "sending" || phaseRef.current === "listening") move("working");
        return;
      }
      if (
        (phaseRef.current === "listening" || phaseRef.current === "sending") &&
        !askedApproval.current &&
        !askedQuestion.current &&
        !allowBargeIn.current
      ) {
        move("working");
        if (talkOverRef.current && micLive.current) through.current = true;
        else hush();
      }
      return;
    }
    allowBargeIn.current = false;
    // Whatever the call was doing, the microphone opens again once the thread is quiet and nothing waits to be read.
    if (phaseRef.current !== "listening" && !queuedJobs.current.size && !askedApproval.current?.submitted) scheduleListen();
  }, [threadBusy, hush, move, scheduleListen]);

  useEffect(() => {
    if (!meeting) return;
    let live = true;
    const read = () => void meetingOpenItems(meeting).then((ids) => { if (live) setHasSomething(ids); });
    read();
    const timer = setInterval(read, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [meeting]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!ownsCall() || event.repeat) return;
      const key = callKey(event);
      if (key === "hang-up") {
        event.preventDefault();
        if (expanded) setExpanded(false);
        else endCall(group.id);
      } else if (key === "stop-reading" && (speaker.isSpeaking() || phaseRef.current === "speaking")) {
        event.preventDefault();
        interruptSpeech();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [group.id, interruptSpeech, expanded, ownsCall]);

  const speakingMember = members.find((member) => member.id === speakingMemberId);
  const preparing = phase === "speaking" && speech.status === "preparing";
  const workingMember = members.find((member) => member.id === workingId);
  const isReading = phase === "speaking" && Boolean(readingText);

  function phaseStatus(): string {
    if (phase === "listening") return t(pushToTalk ? "call.turns.pushToTalk" : "call.turns.listening");
    if (phase === "sending") return t("call.group.bringingIn");
    if (preparing) return t("call.group.thinking");
    if (phase === "speaking") return t("call.group.speaking", { name: speakingMember?.name ?? t("call.group.member") });
    return workingMember ? t("call.group.working", { name: workingMember.name }) : t("chat.activity.working");
  }

  function sayHint(): string {
    if (muted) return "";
    if (pushToTalk) return t("call.turns.releaseToSend", { keys: pushToTalkKeys() });
    if (!blockers) return t("call.group.sayPrompt");
    if (!blockers.current) return "";
    if (!blockers.current.choices.length) return t("call.group.blocker.free");
    return t(blockers.current.allowsCustom ? "call.group.blocker.alternative" : "call.group.blocker.say");
  }

  function barWords(): string {
    if (phase === "listening") return heard || sayHint();
    if (phase === "speaking") return speech.caption ?? "";
    return workingMember ? t("call.group.inTurn") : "";
  }

  function decisionGuidance(): string | undefined {
    if (note) return t("call.group.listeningOff");
    if (muted) return t(blockers?.current?.choices.length ? "call.group.mutedHint" : "call.group.unmuteHint");
    if (isReading) return t(talkOver ? "call.group.talkOverHint" : "call.group.interruptHint");
    return phase === "listening" ? undefined : t("call.group.thinking");
  }

  const retryMic = () => {
    micFailed.current = false;
    setNote(null);
    if (!queuedJobs.current.size && !askedApproval.current?.submitted) listen();
  };
  const toggleMute = () => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      resumeThrough.current = through.current;
      letGo();
      speaker.resume();
      hush();
      setHeard("");
    } else if (phaseRef.current === "listening") {
      listen();
    } else if (phaseRef.current === "speaking") {
      if (talkOverRef.current && !micFailed.current) openMic(true);
    } else if (resumeThrough.current && !queuedJobs.current.size && !askedApproval.current?.submitted) {
      resumeThrough.current = false;
      keepListening();
    }
  };
  const face = speakingMember ?? workingMember ?? members[0];
  const faceState =
    speakingMember ? "sending" : workingMember ? "working" : phase === "listening" ? "listening" : normalizeState(face?.mascotExpression) ?? "happy";
  const status = phaseStatus();
  const caption = speech.caption ?? readingText;
  const prefix = speakingMember?.name + ". ";
  const now = {
    speakingId: preparing ? null : speakingMemberId,
    askingId: approval?.message.from?.botId ?? question?.from?.botId ?? blockers?.current?.botId ?? null,
    workingId: preparing ? speakingMemberId : workingId,
    queuedIds: [...toRead, ...roomThreadQueue(group, group.threadId).map(entry => entry.botId)],
    hasSomethingIds: hasSomething,
    awayIds: members.filter(member => group.holds?.[member.id] || member.movedTo).map(member => member.id),
  };
  const decisions = blockers && (
    <MeetingBlockers
      stage={expanded} guidance={decisionGuidance()} members={members} view={blockers} sending={sendingChoice === blockers.token} error={failedChoice === blockers.token}
      onAnswer={choose} onDismiss={() => setDismissed(blockers.token)}
    />
  );
  const end = () => { if (ownsCall()) endCall(group.id); };
  if (meeting && expanded) return (
    <MeetingStage
      name={groupDisplayName(group)} callId={group.id} startedAt={startedAt} members={members} messages={messages} profile={config?.profile}
      now={now} phase={preparing ? "working" : phase} status={status} level={level} heard={heard}
      caption={speakingMember && caption.startsWith(prefix) ? caption.slice(prefix.length) : caption}
      muted={muted} captions={captions} reading={isReading}
      needsReview={Boolean(approval || question)} waiting={Boolean(blockers?.current)} blockers={decisions}
      note={note} noteFix={noteFix?.note === note ? noteFix.key : null} error={speech.error}
      onRetry={retryMic} onCaptions={() => setCaptions(value => !value)} onMinimize={() => setExpanded(false)}
      onMute={toggleMute} onInterrupt={interruptSpeech} onEnd={end}
    />
  );

  return (
    <TurnsCallBar
      callId={group.id}
      label={t("call.group.with", { name: groupDisplayName(group) })}
      people={decisions || <MeetingSeats members={members} now={now} />}
      onExpand={meeting ? () => setExpanded(true) : undefined}
      keysHint={nativeRoom ? t("call.live.hangUp") : t("call.group.keysHint", { keys: pushToTalkKeys() })}
      avatar={!blockers?.current && face ? <BotAvatar bot={face} state={faceState} size={24} /> : null}
      name={blockers?.current ? undefined : groupDisplayName(group)}
      phase={phase}
      status={phase === "listening" && muted ? t("call.turns.muted") : status}
      words={barWords()}
      wordsQuiet={!heard}
      level={level}
      muted={muted}
      reading={speaker.isSpeaking()}
      note={note}
      noteFix={noteFix?.note === note ? noteFix.key : null}
      error={speech.error}
      onMute={toggleMute}
      onEnd={end}
      onStopReading={interruptSpeech}
      onRetry={retryMic}
    />
  );
}
