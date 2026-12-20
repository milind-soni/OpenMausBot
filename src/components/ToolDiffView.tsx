import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { parseUnifiedDiff, type DiffLineKind } from "@/lib/unified-diff";
import type { WireToolDiff } from "../../shared/wire-tool";
import { CopyFeedbackIcon } from "./CopyFeedbackIcon";

const LINE_TONES: Record<DiffLineKind, string> = {
  add: "bg-success/12 border-success/60 text-ink",
  del: "bg-danger/12 border-danger/60 text-ink",
  context: "border-transparent text-ink",
  meta: "border-transparent text-ink-tertiary",
};

const LINE_PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  context: " ",
  meta: " ",
};

export function ToolDiffView({ diff }: { diff: WireToolDiff }) {
  const files = useMemo(() => parseUnifiedDiff(diff.patch), [diff.patch]);
  const { state, copy } = useCopyFeedback(diff.patch);
  const showGutter = diff.located !== false;
  const copyLabel =
    state === "copied"
      ? t("toolDetail.diffCopied")
      : state === "failed"
        ? t("toolDetail.diffCopyFailed")
        : t("toolDetail.diffCopy");
  const copyAnnouncement =
    state === "copied"
      ? t("toolDetail.diffCopied")
      : state === "failed"
        ? t("toolDetail.diffCopyFailed")
        : "";

  return (
    <div className="space-y-1">
      <div className="text-[12px] font-medium text-ink-secondary">{t("toolDetail.diff")}</div>
      <div className="overflow-hidden rounded-lg border border-hairline/40 bg-inset" data-testid="tool-diff">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline/40 bg-panel px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              dir="ltr"
              className="min-w-0 truncate font-mono text-[12px] leading-5 text-ink"
              title={diff.path}
              data-testid="tool-diff-path"
            >
              {diff.path}
            </span>
            {diff.isNew && (
              <span
                className="shrink-0 rounded bg-raised/70 px-1.5 py-0.5 text-[12px] leading-4 font-medium text-ink-secondary"
                data-testid="tool-diff-badge-new"
              >
                {t("toolDetail.diffNewFile")}
              </span>
            )}
            {!showGutter && (
              <span
                className="shrink-0 rounded bg-raised/70 px-1.5 py-0.5 text-[12px] leading-4 font-medium text-ink-secondary"
                data-testid="tool-diff-badge-approx"
              >
                {t("toolDetail.diffApproxLines")}
              </span>
            )}
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            {(diff.added > 0 || diff.removed > 0) && (
              <span
                dir="ltr"
                className="flex items-center gap-1.5 font-mono text-[12px] leading-5 tabular-nums"
                data-testid="tool-diff-stats"
              >
                <span className="sr-only">
                  {t("toolDetail.diffStats", { added: diff.added, removed: diff.removed })}
                </span>
                {diff.added > 0 && (
                  <span className="text-success" aria-hidden="true" data-testid="tool-diff-added">
                    +{diff.added}
                  </span>
                )}
                {diff.removed > 0 && (
                  <span className="text-danger" aria-hidden="true" data-testid="tool-diff-removed">
                    −{diff.removed}
                  </span>
                )}
              </span>
            )}
            <button
              type="button"
              onClick={copy}
              aria-label={copyLabel}
              title={copyLabel}
              data-testid="tool-diff-copy"
              className="inline-flex size-7 touch:size-10 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              <CopyFeedbackIcon state={state} size={14} />
            </button>
            <span className="sr-only" role="status" aria-live="polite">
              {copyAnnouncement}
            </span>
          </div>
        </div>

        <div dir="ltr" className="max-h-72 overflow-auto" data-testid="tool-diff-scroll">
          {files.length > 0 ? (
            <div className="min-w-full w-max font-mono text-[12px] leading-5">
              {files.map((file, fileIndex) => {
                const fileLabel = file.newPath && file.newPath !== "/dev/null" ? file.newPath : file.oldPath;
                return (
                  <div key={`${fileLabel ?? "file"}-${fileIndex}`}>
                    {files.length > 1 && fileLabel && (
                      <div
                        className={cn(
                          "border-b border-hairline/40 bg-panel px-2.5 py-1 font-mono text-[12px] leading-5 text-ink-secondary",
                          fileIndex > 0 && "border-t",
                        )}
                        data-testid="tool-diff-file"
                      >
                        {fileLabel}
                      </div>
                    )}
                    {file.hunks.map((hunk, hunkIndex) => (
                      <div key={`${hunk.header}-${hunkIndex}`}>
                        {showGutter ? (
                          <div
                            className={cn(
                              "border-b border-hairline/30 bg-panel/60 px-2.5 py-0.5 font-mono text-[12px] leading-5 text-ink-tertiary select-none",
                              (hunkIndex > 0 || (fileIndex > 0 && !fileLabel)) && "border-t",
                            )}
                            data-testid="tool-diff-hunk"
                          >
                            {hunk.header}
                          </div>
                        ) : hunkIndex > 0 ? (
                          <div
                            className="border-y border-hairline/30 bg-panel/60 px-2.5 py-0.5 font-mono text-[12px] leading-5 text-ink-tertiary select-none"
                            aria-hidden="true"
                          >
                            ···
                          </div>
                        ) : null}
                        {hunk.lines.map((line, lineIndex) => (
                          <div
                            key={lineIndex}
                            className={cn("flex min-h-5 items-stretch border-s-2", LINE_TONES[line.kind])}
                            data-diff-kind={line.kind}
                          >
                            {showGutter && (
                              <>
                                <span
                                  className="min-w-9 shrink-0 select-none px-1 text-end font-mono text-[12px] leading-5 tabular-nums text-ink-tertiary"
                                  aria-hidden="true"
                                  data-testid="tool-diff-old-line"
                                >
                                  {line.oldLine ?? ""}
                                </span>
                                <span
                                  className="min-w-9 shrink-0 select-none px-1 text-end font-mono text-[12px] leading-5 tabular-nums text-ink-tertiary"
                                  aria-hidden="true"
                                  data-testid="tool-diff-new-line"
                                >
                                  {line.newLine ?? ""}
                                </span>
                              </>
                            )}
                            <span className="w-5 shrink-0 select-none ps-1.5 text-center text-ink-secondary">
                              {LINE_PREFIX[line.kind]}
                            </span>
                            <span className="flex-1 whitespace-pre pe-3">{line.text}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : (
            <pre className="min-w-full w-max p-2.5 font-mono text-[12px] leading-5 text-ink">{diff.patch}</pre>
          )}
        </div>

        {diff.truncated && (
          <div
            className="border-t border-hairline/40 bg-panel px-2.5 py-1 text-[12px] leading-5 text-ink-secondary"
            data-testid="tool-diff-truncated"
          >
            {t("toolDetail.diffTruncated")}
          </div>
        )}
      </div>
    </div>
  );
}
