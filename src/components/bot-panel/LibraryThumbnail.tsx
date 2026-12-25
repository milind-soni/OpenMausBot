import { useEffect, useState } from "react";

import type { TranscriptFileAttachment } from "@/lib/composer-attachments";
import { smallMessageFileSide } from "@/lib/small-picture";
import { requestMessageFile, type MessageAttachmentContext } from "../AttachmentPreview";
import { FileTypeIcon } from "../FileTypeIcon";

/** Bigger pictures keep their file-type icon: one no small copy could be made of is read whole. */
const LIBRARY_THUMBNAIL_MAX_BYTES = 8 * 1024 * 1024;

const PICTURE = /\.(?:avif|bmp|gif|jpe?g|png|webp)$/i;

/** A picture the bot shared, drawn small in front of its name; any other file, or a picture that cannot be read, keeps
 * its file-type icon. Only files the conversation shares (attached or linked) are read, through that message. */
export function LibraryThumbnail({ file, message }: { file: TranscriptFileAttachment & { linked?: boolean }; message: MessageAttachmentContext }) {
  const picture = PICTURE.test(file.name) && Boolean(file.private || file.linked);
  const [src, setSrc] = useState<{ key: string; url: string } | null>(null);
  const { threadId, messageId } = message;
  const key = `${threadId}:${messageId}:${file.path}`;
  useEffect(() => {
    if (!picture) return;
    const controller = new AbortController();
    let url: string | undefined;
    void requestMessageFile(file.path, { threadId, messageId }, controller.signal, { side: smallMessageFileSide(threadId, 32) ?? undefined })
      .then(async (response) => {
        if (Number(response.headers.get("content-length") ?? 0) > LIBRARY_THUMBNAIL_MAX_BYTES) return controller.abort();
        const blob = await response.blob();
        if (controller.signal.aborted || blob.size > LIBRARY_THUMBNAIL_MAX_BYTES || !blob.type.startsWith("image/")) return;
        url = URL.createObjectURL(blob);
        setSrc({ key, url });
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [picture, key, file.path, threadId, messageId]);
  if (!picture || src?.key !== key) return <FileTypeIcon name={file.name} size={14} />;
  return <img data-library-thumbnail="" src={src.url} alt="" onError={() => setSrc(null)} className="size-8 shrink-0 rounded-md object-cover" />;
}
