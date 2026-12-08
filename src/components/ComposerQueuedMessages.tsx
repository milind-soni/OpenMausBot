import { CornerDownRight, Pencil, Trash2 } from "lucide-react";

import type { SteerQueueReason } from "../../shared/wire";
import { t } from "@/lib/i18n";
import { replySnippet } from "@/lib/replies";
import { splitTranscriptCitations } from "@/lib/citations";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";

const ATTACHMENT_TAG = /<attached-(?:image|file)\s/;

export function queuedHasAttachedImage(text: string): boolean {
  return splitTranscriptAttachments(splitTranscriptCitations(text).display).images.length > 0;
}

export function queuedSteerBlockedByImages(
  items: ReadonlyArray<{ text: string; blockedBy?: "images"; steerBlocked?: true }>,
  canSteerImages: boolean,
): boolean {
  return items.some(
    (item) => item.blockedBy === "images" || item.steerBlocked === true || (!canSteerImages && queuedHasAttachedImage(item.text)),
  );
}

export function composerQueuedSteerState({
  isGroup,
  queuedMessages,
  steerCapabilities,
  groupBusyBotId,
}: {
  isGroup: boolean;
  queuedMessages: ReadonlyArray<{ text: string; blockedBy?: "images"; steerBlocked?: true }>;
  steerCapabilities?: { queueing?: boolean; steerImages?: boolean };
  groupBusyBotId: string | null | undefined;
}) {
  const canSteer = steerCapabilities?.queueing === true;
  const canSteerImages = canSteer && steerCapabilities?.steerImages === true;
  const roomSteers = isGroup && roomSteersQueued(canSteer, groupBusyBotId);
  const directImagesBlockSteer = !isGroup && queuedSteerBlockedByImages(queuedMessages, canSteerImages);
  const roomHeadImagesBlockSteer = Boolean(
    isGroup && roomSteers && queuedMessages[0] && queuedSteerBlockedByImages([queuedMessages[0]], canSteerImages),
  );
  return {
    canSteer,
    roomSteers,
    canSteerDirectQueue: canSteer && !directImagesBlockSteer,
    roomCanSteer: roomSteers && !roomHeadImagesBlockSteer,
    roomHeadImagesBlockSteer,
  };
}

function queuedMessageLabel(text: string): string {
  return splitTranscriptCitations(text).citations.length || ATTACHMENT_TAG.test(text) ? replySnippet(text, 500) : text;
}

export function composerCanSteerQueuedMessages(
  busy: boolean,
  locked: boolean,
  pendingCount: number,
  approvalPending = false,
): boolean {
  return busy && !locked && !approvalPending && pendingCount > 0;
}

export function roomSteersQueued(busyEngineCanSteer: boolean, busyBotId: string | null | undefined): boolean {
  return busyEngineCanSteer || !busyBotId;
}

export const DOUBLE_ENTER_STEER_WINDOW_MS = 1_500;

export function doubleEnterSteerWindowExpiresAt(
  prevPendingCount: number,
  pendingCount: number,
  busy: boolean,
  canSteer: boolean,
  now = Date.now(),
): number | null {
  if (!busy || !canSteer) return null;
  return pendingCount > prevPendingCount ? now + DOUBLE_ENTER_STEER_WINDOW_MS : null;
}

export function doubleEnterSteersQueue(
  windowExpiresAt: number,
  now: number,
  pendingCount: number,
  hasContent: boolean,
): boolean {
  return !hasContent && pendingCount > 0 && now < windowExpiresAt;
}

export function QueuedComposerMessages({
  items,
  onSteer,
  steerMode = "all",
  steering = false,
  steerInterrupts = false,
  held = false,
  imagesHeld = false,
  onCancel,
  onEdit,
  oneThreadPerBot = false,
  onSeePlans,
}: {
  items: Array<{ queueId: string; text: string; reason?: SteerQueueReason; blockedBy?: "images"; steerBlocked?: true }>;
  oneThreadPerBot?: boolean;
  onSeePlans?: () => void;
  onSteer?: () => void;
  steerMode?: "all" | "next";
  steering?: boolean;
  steerInterrupts?: boolean;
  held?: boolean;
  imagesHeld?: boolean;
  onCancel: (queueId: string) => void;
  onEdit?: (queueId: string) => void;
}) {
  if (!items.length) return null;

  const multiple = items.length > 1;
  const steerLabel = steering
    ? t("composer.queued.steering")
    : steerInterrupts
      ? multiple
        ? t(steerMode === "all" ? "composer.queued.stopAndSendAll" : "composer.queued.stopAndSendNext")
        : t("composer.queued.stopAndSend")
      : multiple
        ? steerMode === "all"
          ? t("composer.queued.steerAll")
          : t("composer.queued.steerNext")
        : t("composer.queued.steer");
  const steerDescription = steerInterrupts
    ? multiple
      ? steerMode === "all"
        ? t("composer.queued.steerAllInterruptHint", { count: items.length })
        : t("composer.queued.steerNextInterruptHint")
      : t("composer.queued.steerInterruptHint")
    : multiple
      ? steerMode === "all"
        ? t("composer.queued.steerAllHint", { count: items.length })
        : t("composer.queued.steerNextHint")
      : t("composer.queued.steerHint");

  return (
    <div
      className="relative z-[1] mx-3 -mb-3 max-h-36 overflow-y-auto rounded-t-2xl border border-b-0 border-hairline/40 bg-raised/95 pb-3 shadow-sm backdrop-blur-sm"
      aria-label={
        items.length === 1
          ? t("composer.queued.regionOne")
          : t("composer.queued.regionMany", { count: items.length })
      }
      aria-live="polite"
    >
      {held && <p className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.roomHeld")}</p>}
      {imagesHeld && <p className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.steerImagesHeld")}</p>}
      {items.some((item) => item.reason === "group-turn") && (
        <p className="px-3 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.groupTurn")}</p>
      )}
      {items.some((item) => item.reason === "capacity") && (
        <p className="px-3 pt-2 text-[12px] text-ink-secondary">
          {t(oneThreadPerBot ? "composer.queued.capacityStarter" : "composer.queued.capacity")}
          {oneThreadPerBot && onSeePlans && <>{" "}<button type="button" className="underline" onClick={onSeePlans}>{t("composer.queued.seePlans")}</button></>}
        </p>
      )}
      <ul className="divide-y divide-hairline/25" aria-label={t("composer.queued.list")}>
        {items.map((item, index) => {
          const label = queuedMessageLabel(item.text);
          return <li key={item.queueId} className="flex min-h-10 min-w-0 items-center gap-2 px-2.5 py-1.5">
            <CornerDownRight
              size={14}
              className="shrink-0 text-ink-secondary"
              aria-hidden="true"
            />
            <span dir="auto" className="min-w-0 flex-1 truncate text-[14px] text-ink" title={label}>
              {label}
            </span>
            {index === 0 && onSteer && (
              <button
                type="button"
                onClick={onSteer}
                disabled={steering}
                aria-label={steering ? t("composer.queued.steeringAria") : steerInterrupts ? steerLabel : steerDescription}
                title={steerDescription}
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-wait disabled:opacity-60"
              >
                <CornerDownRight
                  size={13}
                  strokeWidth={2}
                  className={steering ? "animate-pulse" : undefined}
                  aria-hidden="true"
                />
                {steerLabel}
              </button>
            )}
            {onEdit && (
              <button
                type="button"
                onClick={() => onEdit(item.queueId)}
                aria-label={t("composer.queued.editAria", { index: index + 1, count: items.length })}
                title={t("composer.queued.editTitle")}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <Pencil size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onCancel(item.queueId)}
              aria-label={t("composer.queued.deleteAria", { index: index + 1, count: items.length })}
              title={t("composer.queued.deleteTitle")}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </li>;
        })}
      </ul>
    </div>
  );
}
