import { useState } from "react";
import { reviewedSkillSha256, type SkillBatchCardData, type SkillBatchItemStatus } from "../../shared/skill-request";
import { useStoreDispatch } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { SkillRequestPreview } from "./SkillRequestPreview";
import { ASK_QUIET_ANSWER, ASK_SECONDARY_BUTTON } from "./AskCard";

function statusText(status: SkillBatchItemStatus): string {
  if (status === "applied") return t("teamSettings.row.applied");
  if (status === "failed") return t("toolDetail.failed");
  if (status === "rejected") return t("approval.status.denied");
  return t("approval.status.waitingConfirmation");
}

export function SkillBatchPreview({ batch, threadId, interactive = false }: { batch: SkillBatchCardData; threadId?: string; interactive?: boolean }) {
  return (
    <div className="mt-3 space-y-2" data-skill-batch={batch.batchId}>
      {batch.items.map((item) => {
        const reviewed = reviewedSkillSha256(item);
        return (
          <details key={item.stagedId} data-skill-batch-item={item.stagedId} data-status={item.status}>
            <summary className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-2 text-[13px] font-medium text-ink hover:bg-ink/[0.06]" title={item.name}>
              <span className="min-w-0 truncate">{item.name}</span>
              <span className="ms-auto shrink-0 font-normal text-ink-secondary" aria-live="polite">{statusText(item.status)}</span>
            </summary>
            <SkillRequestPreview request={item} />
            {item.error && <p className="mt-2 text-[12px] text-danger">{item.error}</p>}
            {interactive && item.status === "pending" && (
              <BatchDecisionButtons batch={batch} stagedId={item.stagedId} reviewed={reviewed} threadId={threadId} />
            )}
          </details>
        );
      })}
    </div>
  );
}

function BatchDecisionButtons({ batch, stagedId, reviewed, threadId }: { batch: SkillBatchCardData; stagedId: string; reviewed?: string; threadId?: string }) {
  const dispatch = useStoreDispatch();
  const [error, setError] = useState<string>();
  const decide = (behavior: "allow" | "deny") => dispatch({
    type: "decideRequest",
    threadId: threadId ?? batch.threadId,
    requestId: batch.batchId,
    behavior: "allow",
    skillDecisions: { [stagedId]: behavior },
    reviewedSha256ByStage: behavior === "allow" && reviewed ? { [stagedId]: reviewed } : {},
    onError: setError,
  });
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
      {error && <p className="me-auto text-[12px] text-danger" role="alert">{error}</p>}
      <button type="button" className={ASK_SECONDARY_BUTTON} onClick={() => decide("deny")}>{t("approval.action.deny")}</button>
      <button type="button" className={ASK_QUIET_ANSWER} disabled={!reviewed} onClick={() => decide("allow")}>{t("approval.action.confirm")}</button>
    </div>
  );
}
