import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { activeCrossDeptHandoffForBot, activeCrossDeptHandoffForGroup, type CrossDeptHandoffSummary } from "@/lib/cross-dept-handoff";
import { t } from "@/lib/i18n";
import { sameJson } from "@/state/same-json";
import type { Bot, Group } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

/** Live pill in a chat or room header showing an active cross-department handoff (`Engineering → Design · Working`). */
export function CrossDeptHandoffBadge({ handoff, className }: { handoff: CrossDeptHandoffSummary; className?: string }) {
  const running = handoff.state === "running";
  const statusLabel = handoff.state === "running"
    ? t("canvas.edge.running")
    : handoff.state === "queued"
      ? t("canvas.edge.queued")
      : t("team.handoff.waiting");
  return (
    <span
      role="status"
      data-cross-dept-handoff={`${handoff.from}->${handoff.to}`}
      data-cross-dept-state={handoff.state}
      title={t("team.handoff.crossDeptTooltip", { from: handoff.from, to: handoff.to, status: statusLabel })}
      className={cn(
        "inline-flex min-w-0 max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
        running
          ? "border-success/30 bg-success/10 text-success"
          : "border-warning/30 bg-warning/10 text-warning",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          running ? "animate-pulse bg-success" : "bg-warning",
        )}
      />
      <span className="truncate">{handoff.from}</span>
      <ArrowRight size={11} aria-hidden="true" className="shrink-0" />
      <span className="truncate">{handoff.to}</span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0">{statusLabel}</span>
    </span>
  );
}

/** Narrowly-subscribed cross-department handoff indicator for a bot chat header. */
export function BotCrossDeptHandoffBadge({ bot, className }: { bot: Bot; className?: string }) {
  const handoff = useStoreSelector(
    (s) => activeCrossDeptHandoffForBot({ bot, bots: s.bots }),
    sameJson,
  );
  return handoff ? <CrossDeptHandoffBadge handoff={handoff} className={className} /> : null;
}

/** Narrowly-subscribed cross-department handoff indicator for a group/room header. */
export function GroupCrossDeptHandoffBadge({ group, className }: { group: Group; className?: string }) {
  const handoff = useStoreSelector(
    (s) => activeCrossDeptHandoffForGroup({ group, bots: s.bots }),
    sameJson,
  );
  return handoff ? <CrossDeptHandoffBadge handoff={handoff} className={className} /> : null;
}
