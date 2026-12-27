import type { ReviewReport } from "../skill-review.ts";

export type { ReviewReport };

export const reviewLineState = (report: ReviewReport): "nothing" | "queued" | "failed" | null =>
  report.state === "applied" ? null : report.state === "nothing" ? "nothing" : report.state === "queued" || report.state === "deferred" ? "queued" : "failed";
