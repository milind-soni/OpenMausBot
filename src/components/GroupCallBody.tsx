import { groupDisplayName } from "@/lib/group-name";
// Half-duplex like CallView: the native recognizer has no echo cancellation. Replies are queued so a fast second member
// never cuts off the first.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { callKey, currentCall, endCall, newSince } from "@/lib/call";
import { useRoomSpeech } from "@/lib/use-room-speech";
import { useCallLevel } from "@/lib/call-level";
import { routeSpokenGroupMessage } from "@/lib/group-call";
import { normalizeState } from "@/lib/mascot";
import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import { pushToTalkKeys, usePushToTalk } from "@/lib/push-to-talk";
import type { Bot, Group, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";
import { callSpeechEndFix, callSpeechEndNote, speechBridge } from "@/lib/speech";
import { callPauseMs } from "../../shared/live-call";
import { isRoutineApproval, isSkillApproval, pendingApprovals, spokenApprovalPrompt } from "./PendingApproval";
import { titledCard } from "./ApprovalCard";
import { chineseConsent, NO, YES } from "../../shared/call-consent";
import { TurnsCallGuard } from "./TurnsCallGuard";
import { TurnsCallBar } from "./TurnsCallBar";
import type { KeyId } from "./keys/key-catalog";

type Phase = "listening" | "sending" | "working" | "speaking";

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
  // One bridge for the whole call: a voice change mid-call must not stop or hear through another.
  const [nativeRoom] = useState(() => globalThis.window?.ogb?.roomSpeech);
  const [bridge] = useState(() => nativeRoom ? undefined : speechBridge(config));
  const speech = useSpeech();
  const initialPhase: Phase = group.working || group.busyBotId ? "working" : "listening";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [heard, setHeard] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [noteFix, setNoteFix] = useState<{ note: string; key: KeyId } | null>(null);
  const [speakingMemberId, setSpeakingMemberId] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const pushToTalk = usePushToTalk(group.id, bridge, phase === "listening" && !muted, () => {
    setNote(t("call.turns.pushToTalkFailed"));
  });
  const level = useCallLevel(bridge, heard, phase === "listening" && !muted);

  const messages = group.messages;
  const approval = pendingApprovals(messages)[0];
  const question = questionIn(messages);
  const membersRef = useRef(members);
  const busyRef = useRef(Boolean(group.working || group.busyBotId));
  const defaultResponderRef = useRef(group.defaultResponder);
  membersRef.current = members;
  busyRef.current = Boolean(group.working || group.busyBotId);
  defaultResponderRef.current = group.defaultResponder;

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
  } | null>(null);
  const askedQuestion = useRef<{ requestId: string; member?: Bot } | null>(null);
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

  const move = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (alive.current) setPhase(next);
  }, []);

  const endpointMs = useRef(callPauseMs(config?.tts?.callPauseMs));
  endpointMs.current = callPauseMs(config?.tts?.callPauseMs);

  useRoomSpeech(nativeRoom, group.id, group.threadId, phase === "listening" && !muted, endpointMs, setNote);

  const hush = useCallback(() => {
    void bridge?.speechStop();
  }, [bridge]);

  const listen = useCallback(() => {
    if (!alive.current || currentCall() !== group.id) return;
    move("listening");
    setSpeakingMemberId(null);
    setHeard("");
    setNote(null);
    if (mutedRef.current) return;
    void bridge?.speechStart({ endpointMs: endpointMs.current }).catch(() => {
      if (alive.current && currentCall() === group.id) {
        setNote(t("call.turns.micFailed"));
      }
    });
  }, [bridge, group.id, move]);

  const scheduleListen = useCallback(
    (force = false, delay = 140) => {
      if (listenTimer.current) clearTimeout(listenTimer.current);
      listenTimer.current = setTimeout(() => {
        listenTimer.current = null;
        if (!alive.current || currentCall() !== group.id || queuedJobs.current.size) return;
        if (force || allowBargeIn.current || !busyRef.current) listen();
      }, delay);
    },
    [group.id, listen],
  );

  const defaultPlaybackRate = useRef(config?.tts?.playbackRate ?? 1);
  defaultPlaybackRate.current = config?.tts?.playbackRate ?? 1;
  const say = useCallback(
    async (text: string, member?: Bot) => {
      if (!alive.current || currentCall() !== group.id) return false;
      const mine = ++sayGeneration.current;
      move("speaking");
      setSpeakingMemberId(member?.id ?? null);
      hush();
      await speaker.speak(text, { botId: member?.id, voiceId: member?.voice, playbackRate: member?.voicePlaybackRate ?? defaultPlaybackRate.current });
      return alive.current && currentCall() === group.id && sayGeneration.current === mine;
    },
    [group.id, hush, move],
  );

  const enqueueSpeech = useCallback(
    (text: string, member?: Bot, answerAfter = false) => {
      const generation = queueGeneration.current;
      const jobId = ++nextJobId.current;
      queuedJobs.current.add(jobId);
      if (answerAfter) listenWhenDrained.current = true;
      queue.current = queue.current
        .catch(() => {})
        .then(async () => {
          if (generation !== queueGeneration.current) return;
          await say(text, member);
        })
        .finally(() => {
          if (generation !== queueGeneration.current) return;
          queuedJobs.current.delete(jobId);
          if (queuedJobs.current.size) return;
          setSpeakingMemberId(null);
          const force = listenWhenDrained.current;
          listenWhenDrained.current = false;
          scheduleListen(force);
        });
    },
    [say, scheduleListen],
  );

  const interruptSpeech = useCallback(() => {
    const wasBusy = busyRef.current;
    queueGeneration.current += 1;
    queue.current = Promise.resolve();
    queuedJobs.current.clear();
    listenWhenDrained.current = false;
    sayGeneration.current += 1;
    speaker.stop();
    setSpeakingMemberId(null);
    allowBargeIn.current = true;
    if (wasBusy) dispatch({ type: "interruptGroup", groupId: group.id });
    listen();
  }, [dispatch, group.id, listen]);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      queueGeneration.current += 1;
      sayGeneration.current += 1;
      if (listenTimer.current) clearTimeout(listenTimer.current);
    };
  }, [group.id]);

  useEffect(() => {
    if (!bridge) return;
    const offTranscript = bridge.onSpeechTranscript((line) => {
      if (!alive.current || currentCall() !== group.id || phaseRef.current !== "listening") return;
      if (line.error) {
        setNote(t("call.turns.dictationStopped"));
        return;
      }
      if (typeof line.text !== "string") return;
      setHeard(line.text);
      if (line.partial !== false) return;
      const said = line.text.trim();
      if (!said) return listen();

      const openApproval = askedApproval.current;
      if (openApproval) {
        if (openApproval.submitted) {
          move("working");
          hush();
          return;
        }
        // English is read exactly as before; chineseConsent only adds the Chinese answers.
        const decision = YES.test(said) ? "allow" : NO.test(said) ? "deny" : chineseConsent(said);
        if (decision) {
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
                currentCall() !== group.id ||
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
        enqueueSpeech("Sorry — is that a yes or a no?", openApproval.member, true);
        return;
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
        });
        move("working");
        return;
      }

      const routed = routeSpokenGroupMessage(said, membersRef.current);
      if (defaultResponderRef.current.kind === "mentions" && !routed.addressed) {
        listen();
        const names = membersRef.current.map((member) => member.name).join(", ");
        setNote(names ? t("call.group.sayNameOf", { names }) : t("call.group.sayName"));
        return;
      }

      allowBargeIn.current = false;
      move(busyRef.current ? "working" : "sending");
      dispatch({ type: "sendGroup", groupId: group.id, text: routed.text, threadId: group.threadId });
      scheduleListen(false, 600);
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason, message }) => {
      if (!alive.current || currentCall() !== group.id) return;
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
    if ((group.working || group.busyBotId) && !approval && !question) move("working");
    else listen();
    return () => {
      offTranscript();
      offEnd();
      void bridge.speechStop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, dispatch, enqueueSpeech, group.id, group.threadId, hush, listen, move, scheduleListen]);

  useEffect(() => {
    let resumeAfterRoutine = false;
    if (askedApproval.current && approval?.requestId !== askedApproval.current.requestId) {
      resumeAfterRoutine = askedApproval.current.routine && askedApproval.current.submitted;
      askedApproval.current = null;
    }
    if (askedQuestion.current && question?.card?.requestId !== askedQuestion.current.requestId) {
      askedQuestion.current = null;
    }

    if (resumeAfterRoutine && !approval && !question && !group.working && !group.busyBotId) {
      scheduleListen(true);
      return;
    }
    // Voice queue and microphone stay closed until this exact decision settles or its request errors.
    if (askedApproval.current?.submitted) return;

    if (approval && askedApproval.current?.requestId !== approval.requestId) {
      const member = members.find((candidate) => candidate.id === approval.message.from?.botId);
      askedApproval.current = {
        requestId: approval.requestId,
        member,
        routine: isRoutineApproval(approval),
        skill: isSkillApproval(approval),
        submitted: false,
      };
      spokenIds.current.add(approval.message.id);
      const name = member?.name ?? approval.message.from?.name ?? "A group member";
      const skillPrompt = approval.message.card?.skillRequest?.action === "update"
        ? `${name} wants to update a learned skill. Open the group thread to review the complete skill before replacing the current version. You can say no to deny it.`
        : `${name} wants to enable a new learned skill. Open the group thread to review the complete skill before enabling it. You can say no to deny it.`;
      enqueueSpeech(isSkillApproval(approval) && !titledCard(approval.message.card) ? skillPrompt : spokenApprovalPrompt(approval, name), member, true);
    }

    if (question?.card?.requestId && askedQuestion.current?.requestId !== question.card.requestId) {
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
    for (const message of fresh) spokenIds.current.add(message.id);

    const replies = fresh.filter(
      (message) => message.role === "bot" && message.kind === "text" && message.text?.trim(),
    );
    for (const reply of replies) {
      const member = members.find((candidate) => candidate.id === reply.from?.botId);
      enqueueSpeech(reply.text!, member);
    }
    if (!replies.length) {
      const chip = [...fresh].reverse().find((message) => message.kind === "activity" && message.tool?.spoken);
      if (chip?.tool?.spoken) {
        const member = members.find((candidate) => candidate.id === chip.from?.botId);
        enqueueSpeech(chip.tool.spoken, member);
      }
    }
  }, [approval, enqueueSpeech, group.busyBotId, group.working, members, messages, question, scheduleListen]);

  useEffect(() => {
    const busy = Boolean(group.working || group.busyBotId);
    busyRef.current = busy;
    if (busy) {
      if (
        (phaseRef.current === "listening" || phaseRef.current === "sending") &&
        !askedApproval.current &&
        !askedQuestion.current &&
        !allowBargeIn.current
      ) {
        move("working");
        hush();
      }
      return;
    }
    allowBargeIn.current = false;
    if (
      (phaseRef.current === "working" || phaseRef.current === "sending") &&
      !askedApproval.current &&
      !askedQuestion.current
    ) {
      scheduleListen();
    }
  }, [group.busyBotId, group.working, hush, move, scheduleListen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = callKey(event);
      if (key === "hang-up") {
        event.preventDefault();
        endCall(group.id);
      } else if (key === "stop-reading" && speaker.isSpeaking()) {
        event.preventDefault();
        interruptSpeech();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [group.id, interruptSpeech]);

  const speakingMember = members.find((member) => member.id === speakingMemberId);
  const workingMember = members.find((member) => member.id === group.busyBotId);
  const status =
    phase === "listening"
      ? pushToTalk
        ? t("call.turns.pushToTalk")
        : t("call.turns.listening")
      : phase === "sending"
        ? t("call.group.bringingIn")
        : phase === "speaking"
          ? t("call.group.speaking", { name: speakingMember?.name ?? t("call.group.member") })
          : workingMember
            ? t("call.group.working", { name: workingMember.name })
            : t("chat.activity.working");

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
  const face = speakingMember ?? workingMember ?? members[0];
  const faceState =
    speakingMember ? "sending" : workingMember ? "working" : phase === "listening" ? "listening" : normalizeState(face?.mascotExpression) ?? "happy";
  const prompt = muted ? "" : pushToTalk ? t("call.turns.releaseToSend", { keys: pushToTalkKeys() }) : t("call.group.sayPrompt");
  const words = phase === "listening" ? heard || prompt : phase === "speaking" ? speech.caption ?? "" : workingMember ? t("call.group.inTurn") : "";

  return (
    <TurnsCallBar
      callId={group.id}
      label={t("call.turns.with", { name: groupDisplayName(group) })}
      keysHint={nativeRoom ? t("call.live.hangUp") : t("call.group.keysHint", { keys: pushToTalkKeys() })}
      avatar={face ? <BotAvatar bot={face} state={faceState} size={24} /> : null}
      name={groupDisplayName(group)}
      phase={phase}
      status={phase === "listening" && muted ? t("call.turns.muted") : status}
      words={words}
      wordsQuiet={!heard}
      level={level}
      muted={muted}
      reading={speaker.isSpeaking()}
      note={note}
      noteFix={noteFix?.note === note ? noteFix.key : null}
      error={speech.error}
      onMute={toggleMute}
      onEnd={() => endCall(group.id)}
      onStopReading={interruptSpeech}
      onRetry={listen}
    />
  );
}
