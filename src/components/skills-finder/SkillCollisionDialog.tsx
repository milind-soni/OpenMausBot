import { useRef } from "react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import type { SkillImportConflict, SkillScope } from "../../../shared/workspace-skills";

export type CollisionResolution = "merge-scope" | "update" | "rename";

export function SkillCollisionDialog({
  conflicts,
  formatScope,
  busy,
  error,
  onClose,
  onResolve,
}: {
  conflicts: readonly SkillImportConflict[];
  formatScope: (scope: SkillScope) => string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onResolve: (policy: CollisionResolution) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, () => { if (!busy) onClose(); });

  const allIdentical = conflicts.length > 0 && conflicts.every((item) => item.identical);
  const title = conflicts.length === 1
    ? t("skillsFinder.collision.titleOne", { name: conflicts[0]!.name })
    : t("skillsFinder.collision.titleMany", { count: conflicts.length });

  return (
    <div
      className="ui-scrim fixed inset-0 z-[90] flex items-center justify-center p-6"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="skill-collision-title"
        className="ui-modal flex max-h-full w-full max-w-lg flex-col p-5"
      >
        <h2 id="skill-collision-title" dir="auto" className="text-[17px] font-semibold tracking-[-0.01em] text-ink">
          {title}
        </h2>
        <p className="mt-1 text-[13px] text-ink-secondary">
          {t("skillsFinder.collision.subtitle")}
        </p>

        <ul className="mt-4 flex min-h-0 flex-col gap-2.5 overflow-y-auto">
          {conflicts.map((conflict) => {
            const versionDiff = !conflict.identical
              && conflict.existingVersion
              && conflict.incomingVersion
              && conflict.existingVersion !== conflict.incomingVersion;
            const statusText = conflict.identical
              ? t("skillsFinder.collision.identical")
              : versionDiff
                ? t("skillsFinder.collision.versionChange", { from: conflict.existingVersion!, to: conflict.incomingVersion! })
                : t("skillsFinder.collision.differs");
            return (
              <li
                key={conflict.name}
                className="flex flex-col gap-1 rounded-xl border border-hairline bg-card px-3 py-2.5 text-[13px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span dir="auto" className="font-medium text-ink">{conflict.name}</span>
                  <span className={conflict.identical ? "text-[12px] text-ink-secondary" : "text-[12px] font-medium text-warning"}>
                    {statusText}
                  </span>
                </div>
                <div className="text-[12px] text-ink-tertiary">
                  {t("skillsFinder.collision.assignedTo", { scope: formatScope(conflict.existingScope) })}
                </div>
              </li>
            );
          })}
        </ul>

        {error && <div role="alert" className="mt-3 text-[12px] text-danger">{error}</div>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className="ui-button">
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            data-collision-action="rename"
            onClick={() => onResolve("rename")}
            className="ui-button"
          >
            {t("skillsFinder.collision.keepBoth")}
          </button>
          {allIdentical ? (
            <>
              <button
                type="button"
                disabled={busy}
                data-collision-action="update"
                onClick={() => onResolve("update")}
                className="ui-button"
              >
                {t("skillsFinder.collision.replaceExisting")}
              </button>
              <button
                type="button"
                disabled={busy}
                data-collision-action="merge-scope"
                onClick={() => onResolve("merge-scope")}
                className="ui-button ui-button-primary"
              >
                {t("skillsFinder.collision.assignExisting")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                data-collision-action="merge-scope"
                onClick={() => onResolve("merge-scope")}
                className="ui-button"
              >
                {t("skillsFinder.collision.assignExisting")}
              </button>
              <button
                type="button"
                disabled={busy}
                data-collision-action="update"
                onClick={() => onResolve("update")}
                className="ui-button ui-button-primary"
              >
                {t("skillsFinder.collision.replaceExisting")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
