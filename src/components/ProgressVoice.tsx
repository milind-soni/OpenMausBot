import { useEffect, useState } from "react";
import { Loader2, Square, Volume2 } from "lucide-react";
import { t } from "@/lib/i18n";
import { isLiveCallRunning, useLiveMedia } from "@/lib/live-call-media";
import { speaker } from "@/lib/tts";
import type { Bot, ConfigStatus } from "@/state/store";
import { useSpeakAction } from "./SpeakButton";

export function ProgressVoice({ bot, text, tts, localVoice }: { bot: Bot; text: string; tts: ConfigStatus["tts"]; localVoice: boolean }) {
  const calling = isLiveCallRunning(useLiveMedia().phase);
  const messageId = `progress:${bot.threadId}`;
  const [error, setError] = useState<string | null>(null);
  const { mine, preparing, ready, toggle } = useSpeakAction({
    messageId, text, botId: bot.id, voiceId: bot.voice, playbackRate: bot.voicePlaybackRate ?? tts?.playbackRate ?? 1,
    tts, localVoice, onPlaybackError: setError,
  });
  useEffect(() => () => {
    if (speaker.isSpeaking(messageId)) speaker.stop();
  }, [messageId, calling]);
  if (calling || (!ready && !mine)) return null;
  const label = t(mine ? "chat.speak.stop" : "chat.now.readProgress");
  const Icon = preparing ? Loader2 : mine ? Square : Volume2;
  return (
    <>
      <button type="button" aria-label={label} title={error || label} aria-busy={preparing} onClick={toggle}
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink">
        <Icon aria-hidden="true" size={15} className={preparing ? "animate-spin motion-reduce:animate-none" : mine ? "fill-current" : error ? "text-danger" : ""} />
      </button>
      {error && <span role="status" className="sr-only">{error}</span>}
    </>
  );
}
