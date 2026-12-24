import { fileKindTone, fileTypeIcon } from "@/lib/file-type-icon";
import { cn } from "@/lib/cn";

export function FileTypeIcon({ name, size, className }: { name: string; size: number; className?: string }) {
  const Icon = fileTypeIcon(name);
  return <Icon size={size} className={cn("shrink-0", className)} aria-hidden="true" />;
}

/** A file chip's lead in a reply's files card: a small square in the colour of the file's kind. */
export function FileKindDot({ name }: { name: string }) {
  return <span aria-hidden="true" className={cn("size-2.5 shrink-0 rounded-xs", fileKindTone(name))} />;
}
