import { useState } from "react";
import { ZoomIn } from "lucide-react";

import { LazyAttachmentPreviewDialog, type MessageAttachmentContext, type PreviewImage } from "@/components/AttachmentPreview";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { smallPictureSrc } from "@/lib/small-picture";
import type { Message } from "@/state/store";

import { resolvePreviewQueue, useTranscriptImageQueue } from "./image-preview-queue-context";

export function screenFramePreview(message: MessageAttachmentContext, mime = "image/png"): PreviewImage {
  const src = `/api/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.messageId)}/image`;
  return {
    src,
    name: t("chat.botScreen"),
    downloadUrl: src,
    downloadName: mime === "image/jpeg" ? "screen.jpg" : "screen.png",
  };
}

export function ScreenFrame({ threadId, message }: { threadId: string; message: Message }) {
  const [dialogQueue, setDialogQueue] = useState<{ images: PreviewImage[]; initialIndex: number } | null>(null);
  const transcriptQueue = useTranscriptImageQueue();
  if (!message.hasImage && !message.png) return null;
  const image = screenFramePreview({ threadId, messageId: message.id }, message.mime);
  const label = t("computer.screenOf", { name: productName() });
  const queue = resolvePreviewQueue(transcriptQueue, {
    messageId: message.id,
    kind: "screen",
    matchKey: message.id,
    image,
  });
  return (
    <div className="flex justify-start">
      <button
        type="button"
        onClick={() => setDialogQueue(queue)}
        aria-label={t("attach.previewAria", { name: label })}
        aria-haspopup="dialog"
        className="inline-flex min-w-0 max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] items-center gap-2 rounded-xl border border-hairline bg-card p-1.5 pr-3 text-left text-[13px] text-ink-secondary hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
      >
        <img
          src={smallPictureSrc(image.src, 48)}
          alt=""
          loading="lazy"
          width={48}
          height={32}
          className="h-8 w-12 shrink-0 rounded-md bg-control object-contain"
        />
        <span className="truncate">{label}</span>
        <ZoomIn aria-hidden size={15} className="shrink-0" />
      </button>
      {dialogQueue && <LazyAttachmentPreviewDialog image={dialogQueue.images[dialogQueue.initialIndex] ?? image} images={dialogQueue.images} initialIndex={dialogQueue.initialIndex} onClose={() => setDialogQueue(null)} />}
    </div>
  );
}
