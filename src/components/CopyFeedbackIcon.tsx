import { Check, Copy, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { CopyFeedback } from "@/lib/copy-text";

/** Morphs cleanly between Copy, Check (with stroke draw), and X without layout shift. */
export function CopyFeedbackIcon({ state, size = 14, className }: { state: CopyFeedback; size?: number; className?: string }) {
  if (state === "failed") {
    return <X key="failed" size={size} className={cn("animate-icon-morph text-danger", className)} aria-hidden="true" />;
  }
  if (state === "copied") {
    return <Check key="copied" size={size} className={cn("check-in text-success", className)} aria-hidden="true" />;
  }
  return <Copy key="idle" size={size} className={cn("animate-icon-morph", className)} aria-hidden="true" />;
}
