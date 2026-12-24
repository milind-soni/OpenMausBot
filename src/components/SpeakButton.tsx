import { Loader2, Pause, Play, Square, Volume2 } from "lucide-react";

import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import type { ConfigStatus } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ACTION_ICON } from "@/components/MessageActions";

type SpeakArgs = {
  text: string;
  botId?: string;
  messageId: string;
  voiceId?: string;
  playbackRate?: number;
  tts: ConfigStatus["tts"];
  localVoice: boolean;
  onPlaybackError?: (error: string | null) => void;
};

/** Whether a message can be read aloud now: this device's own voice, or a set-up voice service with a voice picked. */
export function speakReady(tts: ConfigStatus["tts"], voiceId: string | undefined, localVoice: boolean): boolean {
  return localVoice || (Boolean(tts?.configured) && Boolean(voiceId || tts?.voice));
}

export function useSpeakAction({ text, botId, messageId, voiceId, playbackRate, tts, localVoice, onPlaybackError }: SpeakArgs) {
  const speech = useSpeech();
  const configured = localVoice || Boolean(tts?.configured);
  const ready = speakReady(tts, voiceId, localVoice);
  const mine = speech.messageId === messageId && speech.status !== "idle";
  const preparing = mine && speech.status === "preparing";
  const label = mine ? t("chat.speak.stop") : !configured
    ? t((tts?.provider ?? "elevenlabs") === "elevenlabs" ? "chat.speak.needsKey" : "chat.speak.needsSetup")
    : !ready
      ? t("chat.speak.needsVoice")
      : t("chat.speak.read");
  const toggle = () => {
    if (mine) return speaker.stop();
    onPlaybackError?.(null);
    void speaker.speak(text, { botId, messageId, voiceId, playbackRate, onError: onPlaybackError });
  };
  return { ready, mine, preparing, paused: mine && speech.status === "paused", label, toggle };
}

export function SpeakButton({ className, ...args }: SpeakArgs & { className?: string }) {
  const { ready, mine, preparing, paused, label, toggle } = useSpeakAction(args);
  if (!mine && (!ready || !args.text.trim())) return null;
  const action = cn(
    "rounded-md p-1.5 text-ink-secondary transition-opacity hover:bg-raised hover:text-ink",
    mine ? "text-accent opacity-100" : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100",
    className,
  );
  const pauseLabel = t(paused ? "chat.speak.resume" : "chat.speak.pause");
  return (
    <>
      {mine && !preparing && (
        <button type="button" onClick={() => paused ? speaker.resume() : speaker.pause()} aria-label={pauseLabel} title={pauseLabel} className={action}>
          {paused ? <Play {...ACTION_ICON} /> : <Pause {...ACTION_ICON} />}
        </button>
      )}
      <button type="button" onClick={toggle} aria-label={label} title={label} className={action}>
        {preparing ? <Loader2 {...ACTION_ICON} className="animate-spin" /> : mine ? <Square {...ACTION_ICON} className="fill-current" /> : <Volume2 {...ACTION_ICON} />}
      </button>
    </>
  );
}
