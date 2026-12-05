import { fileTypeIcon } from "@/lib/file-type-icon";
import { cn } from "@/lib/cn";

export function FileTypeIcon({ name, size, className }: { name: string; size: number; className?: string }) {
  const Icon = fileTypeIcon(name);
  return <Icon size={size} className={cn("shrink-0", className)} aria-hidden="true" />;
}
