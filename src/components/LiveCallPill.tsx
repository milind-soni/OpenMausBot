import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import { hangUpLiveCall, isLiveCallRunning, liveCallChord, setLiveMuted, useLiveMedia, type LiveMediaState } from "@/lib/live-call-media";
import { useStoreSelector } from "@/state/store-select";
import type { LiveCallState } from "../../shared/wire";

export function liveBadgeFor(botId: string, media: LiveMediaState, server: LiveCallState | null): boolean {
  if (media.botId === botId && isLiveCallRunning(media.phase)) return true;
  return Boolean(server && server.status !== "ended" && server.botId === botId);
}

function useCallElsewhere(currentBotId: string | null) {
  const media = useLiveMedia();
  const active = isLiveCallRunning(media.phase);
  const bot = useStoreSelector((state) => (active ? state.bots.find((candidate) => candidate.id === media.botId) : undefined));
  const onScreen = Boolean(bot && bot.id === currentBotId && bot.threadId === media.threadId);
  return { media, bot: onScreen ? undefined : bot, threadId: media.threadId };
}

export function LiveCallPill({ onOpen, currentBotId, iconOnly = false }: {
  onOpen: (botId: string, threadId: string) => void;
  currentBotId: string | null;
  iconOnly?: boolean;
}) {
  const { media, bot, threadId } = useCallElsewhere(currentBotId);
  if (!bot || !threadId) return null;
  const title = t("call.live.pill", { name: bot.name });
  const ending = media.phase === "ending";
  const round = "flex shrink-0 items-center justify-center rounded-full p-1.5";
  const isMac = isMacPlatform();
  const muteLabel = media.muted ? t("call.live.unmute") : t("call.live.mute");
  const muteChord = liveCallChord("mute", isMac);
  const hangUpChord = liveCallChord("hangUp", isMac);
  const mute = (
    <button
      type="button"
      aria-label={muteLabel}
      aria-pressed={media.muted}
      aria-keyshortcuts={muteChord.aria}
      title={`${muteLabel} (${muteChord.text})`}
      onClick={() => setLiveMuted(!media.muted)}
      className={cn(round, media.muted ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink")}
    >
      {media.muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
    </button>
  );
  const hangUp = (
    <button
      type="button"
      disabled={ending}
      aria-label={t("call.live.hangUp")}
      aria-keyshortcuts={hangUpChord.aria}
      title={`${t("call.live.hangUp")} (${hangUpChord.text})`}
      onClick={() => void hangUpLiveCall()}
      className={cn(round, "bg-danger text-white hover:brightness-110 disabled:opacity-60")}
    >
      <PhoneOff className="size-3.5" />
    </button>
  );
  if (iconOnly) {
    return (
      <div className="mx-2 mb-2 flex flex-col items-center gap-1 rounded-xl border border-success/40 bg-panel py-1.5">
        <button
          type="button"
          aria-label={title}
          title={t("call.live.back")}
          onClick={() => onOpen(bot.id, threadId)}
          className={cn(round, "relative text-success hover:bg-raised")}
        >
          <Phone className="size-4" />
          <span className="absolute right-0.5 top-0.5 size-1.5 animate-pulse motion-reduce:animate-none rounded-full bg-success" aria-hidden />
        </button>
        {mute}
        {hangUp}
      </div>
    );
  }
  return (
    <div className="mx-2 mb-2 flex items-center gap-1 rounded-xl border border-success/40 bg-panel px-2 py-1.5 text-[13px] text-ink">
      <button type="button" onClick={() => onOpen(bot.id, threadId)} title={t("call.live.back")} className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <span className="size-2 shrink-0 animate-pulse motion-reduce:animate-none rounded-full bg-success" aria-hidden />
        <span className="truncate">{title}</span>
      </button>
      {mute}
      {hangUp}
    </div>
  );
}

export function LiveCallChip({ currentBotId, onOpen }: { currentBotId: string; onOpen: (botId: string, threadId: string) => void }) {
  const { bot, threadId } = useCallElsewhere(currentBotId);
  if (!bot || !threadId) return null;
  return (
    <button
      type="button"
      onClick={() => onOpen(bot.id, threadId)}
      title={t("call.live.pill", { name: bot.name })}
      className="flex shrink-0 items-center gap-1.5 rounded-full border border-success/40 px-2.5 py-1 text-[12px] text-ink hover:bg-raised md:hidden"
    >
      <span className="size-2 animate-pulse motion-reduce:animate-none rounded-full bg-success" aria-hidden />
      {t("call.live.back")}
    </button>
  );
}
