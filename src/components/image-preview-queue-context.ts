import { createContext, useContext } from "react";

import type { PreviewImage } from "./AttachmentPreview";

export interface TranscriptImageEntry {
  /** Globally unique entry key within the thread (`attach:...`, `md:...`, `media:...`, `screen:...`). */
  key: string;
  messageId: string;
  kind: "attach" | "md" | "media" | "screen";
  /** Match identifier inside the message (attachment identity, markdown sourceOffset, or messageId). */
  matchKey: string;
  /** Original markdown source URL (for external image matching and table-split fallback matching). */
  sourceUrl?: string;
  image: PreviewImage;
}

export interface PreviewQueueRequest {
  messageId?: string;
  kind: TranscriptImageEntry["kind"];
  matchKey: string;
  sourceUrl?: string;
  image: PreviewImage;
  /** Fallback list when rendered outside a transcript queue provider. */
  fallbackImages?: PreviewImage[];
}

export interface TranscriptImageQueueContextValue {
  entries: readonly TranscriptImageEntry[];
  approveExternal: (url: string, messageId?: string) => void;
  isExternalApproved: (url: string, messageId?: string) => boolean;
}

export const TranscriptImageQueueContext = createContext<TranscriptImageQueueContextValue | null>(null);

export function useTranscriptImageQueue(): TranscriptImageQueueContextValue | null {
  return useContext(TranscriptImageQueueContext);
}

/** Resolve the ordered thread preview list and starting index for an image clicked in a transcript entry point. */
export function resolvePreviewQueue(
  queue: TranscriptImageQueueContextValue | null,
  request: PreviewQueueRequest,
): { images: PreviewImage[]; initialIndex: number } {
  if (queue && queue.entries.length > 0) {
    let idx = -1;
    if (request.messageId !== undefined) {
      idx = queue.entries.findIndex(
        (entry) =>
          entry.messageId === request.messageId &&
          entry.kind === request.kind &&
          entry.matchKey === request.matchKey,
      );
      if (idx < 0 && request.kind === "md") {
        idx = queue.entries.findIndex(
          (entry) =>
            entry.messageId === request.messageId &&
            entry.kind === "md" &&
            ((request.sourceUrl !== undefined && entry.sourceUrl === request.sourceUrl) ||
              entry.image.src === request.image.src),
        );
      }
      if (idx < 0 && request.kind === "attach") {
        idx = queue.entries.findIndex(
          (entry) =>
            entry.messageId === request.messageId &&
            entry.kind === "attach" &&
            entry.image.src === request.image.src,
        );
      }
    } else {
      idx = queue.entries.findIndex((entry) => entry.image.src === request.image.src);
    }
    if (idx >= 0) {
      return {
        images: queue.entries.map((entry) => entry.image),
        initialIndex: idx,
      };
    }
  }
  const fallback = request.fallbackImages?.length ? [...request.fallbackImages] : [request.image];
  const fallbackIdx = Math.max(0, fallback.findIndex((item) => item.src === request.image.src));
  return { images: fallback, initialIndex: fallbackIdx };
}
