import type { LucideIcon } from "lucide-react";

/** What a face is to a bot: the kind of a file, or a folder, at the start of its row. */
export const FileChip = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-ink/[0.06] text-ink-secondary"><Icon size={18} /></span>
);
