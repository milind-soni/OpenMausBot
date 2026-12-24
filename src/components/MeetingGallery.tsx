import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { AudioLines, Clock3, Hand, Loader2, MessageCircleQuestion, MicOff, UserRound, UserRoundMinus } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { galleryLayout } from "@/lib/meeting-gallery";
import { seatState, type MeetingNow } from "@/lib/meeting-seats";
import { profileInitials } from "@/lib/profile-name";
import { reducedMotion } from "@/lib/onboarding";
import type { Bot, ConfigStatus } from "@/state/store";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { seatFace, seatLabel } from "./MeetingSeats";
import { LevelMeter } from "./TurnsCallBar";

const seatIcon = {
  asking: MessageCircleQuestion, "has-something": Hand, next: Clock3, working: Loader2, away: UserRoundMinus,
  speaking: null, present: null,
};

export function MeetingGallery({ members, now, profile, level, muted, talking, withPanels }: {
  members: Bot[];
  now: MeetingNow;
  profile?: ConfigStatus["profile"];
  level: number;
  muted: boolean;
  talking: boolean;
  withPanels: boolean;
}) {
  const grid = useRef<HTMLUListElement>(null);
  const [size, setSize] = useState({ width: 960, height: 560 });
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const resize = () => {
      const width = node.clientWidth, height = node.clientHeight;
      if (width && height) setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const all = [...members, null];
  const { columns, rows, avatar, lastRowStart, scroll } = galleryLayout(all.length, size.width, size.height);
  const firstInLastRow = (rows - 1) * columns;
  const still = reducedMotion();
  const speaker = talking ? members.length : members.findIndex(member => member.id === now.speakingId);
  const col = (i: number) => i % columns + (i >= firstInLastRow ? (lastRowStart - 1) / 2 : 0);
  useLayoutEffect(() => {
    if (scroll) grid.current?.querySelector<HTMLElement>('[data-seat="speaking"]')?.scrollIntoView?.({ block: "nearest" });
  }, [scroll, now.speakingId, talking]);

  return (
    <ul ref={grid} data-meeting-seats aria-label={t("call.group.people")}
      className={cn("grid min-h-0 min-w-0 flex-1 gap-3 overflow-y-auto overscroll-contain", withPanels && "max-[1080px]:hidden")}
      style={{ gridTemplateColumns: `repeat(${columns * 2}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(92px, 1fr))` }}>
      {all.map((bot, index) => {
        const yours = talking && !muted ? "speaking" : "present";
        const state = bot ? seatState(bot.id, now) : yours;
        const active = state === "speaking";
        const Icon = seatIcon[state];
        const label = !bot && muted ? t("call.turns.muted") : seatLabel(state);
        const name = bot?.name ?? t("sidebar.profile.you");
        const gaze = still || speaker < 0 || active || state === "away" ? undefined : {
          x: Math.sign(col(speaker) - col(index)) * 0.6,
          y: Math.sign(Math.floor(speaker / columns) - Math.floor(index / columns)) * 0.5,
        };
        const paint = bot ? `var(--identity-${bot.color})` : "var(--color-ink)";
        const style: CSSProperties = {
          gridColumn: index === firstInLastRow ? lastRowStart + " / span 2" : "span 2",
          background: `radial-gradient(ellipse at 50% 46%, color-mix(in srgb, ${paint} ${bot ? 18 : 7}%, var(--color-panel)), color-mix(in srgb, ${paint} ${bot ? 7 : 3}%, var(--color-panel)))`,
        };
        return (
          <li key={bot ? "bot-" + bot.id : "self"} data-meeting-participant={bot?.id ?? "self"} data-seat={state}
            className={cn("@container relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-xl", active && "inset-ring-2 inset-ring-success")}
            style={style}>
            <div aria-hidden="true" className={cn("flex -translate-y-1 items-center justify-center", state === "away" && "opacity-50")}>
              {bot ? <BotAvatar bot={bot} state={active ? "happy" : seatFace[state]} size={avatar} animated={still ? false : active || undefined} gaze={gaze} trackPointer={false} /> :
                <InitialsAvatar initials={profileInitials(profile)} avatarUrl={profile?.avatarUrl} size={Math.round(avatar * 0.84)}
                  className="bg-ink/[0.09] text-ink" fallback={profile?.name?.trim() ? undefined : <UserRound size={Math.round(avatar * 0.36)} />} />}
            </div>
            <div className={cn("absolute inset-x-0 bottom-0 flex min-w-0 items-center justify-between gap-2", avatar < 78 ? "p-2" : "p-4")}>
              <span className="flex min-w-0 items-center gap-2">
                {!bot && muted && <MicOff size={14} aria-hidden="true" className="shrink-0 text-danger" />}
                <bdi className="truncate text-[14px] leading-5 font-medium text-ink" title={name}>{name}</bdi>
              </span>
              {label && (
                <span title={label} className={cn("flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary @max-[230px]:shrink-0", active && "shrink-0 font-medium text-ink")}>
                  {active && (bot ? <AudioLines size={16} className="shrink-0 text-success" aria-hidden="true" /> : <LevelMeter level={level} />)}
                  {Icon && <Icon size={15} aria-hidden="true" className={cn("shrink-0 @min-[230px]:hidden", state === "working" && "animate-spin motion-reduce:animate-none")} />}
                  <span className="truncate @max-[230px]:sr-only">{label}</span>
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
