import { useState } from "react";
import { ZoomIn } from "lucide-react";

import { LazyAttachmentPreviewDialog, type MessageAttachmentContext, type PreviewImage } from "@/components/AttachmentPreview";
import { t } from "@/lib/i18n";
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
        aria-label={t("attach.previewAria", { name: image.name })}
        className="group/image relative w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] overflow-hidden rounded-2xl border border-hairline/40 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <img
          src={image.src}
          alt={image.name}
          className="block max-w-full transition duration-200 group-hover/image:scale-[1.015]"
        />
        <span
          aria-hidden
          className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-within/image:opacity-100"
        >
          <ZoomIn size={13} />
        </span>
      </button>
      {dialogQueue && <LazyAttachmentPreviewDialog image={dialogQueue.images[dialogQueue.initialIndex] ?? image} images={dialogQueue.images} initialIndex={dialogQueue.initialIndex} onClose={() => setDialogQueue(null)} />}
    </div>
  );
}
