import type { CSSProperties } from "react";
import type { MausMotion, MausState } from "@/lib/mascot";

export interface BeatProps {
  onNext: () => void;
  onSkip: () => void;
  setMascot: (state: MausState) => void;
  bump: (motion: Exclude<MausMotion, "none">) => void;
}

export const inputClass =
  "w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2.5 text-[15px] text-ink placeholder:text-ink-secondary focus:outline-none";

export function staggerIndex(i: number): CSSProperties {
  return { "--i": i } as CSSProperties;
}

