import { createContext, useContext } from "react";

import type { PreviewImage } from "./AttachmentPreview";

export interface TranscriptImageEntry {
  /** Globally unique entry key within the thread (`attach:...`, `md:...`, `media:...`, `screen:...`). */
  key: string;
  messageId: string;
  kind: "attach" | "md" | "media" | "screen";
  /** Match identifier inside the message (attachment identity, markdown sourceOffset, or messageId). */
  matchKey: string;
  /** Normalized markdown source URL (for external image matching and table-split fallback matching). */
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

/** Normalize an external HTTP(S) URL so raw markdown destinations match browser-encoded `img.src`. */
export function normalizeExternalImageUrl(url: string): string {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function compatibleMarkdownSource(entry: TranscriptImageEntry, request: PreviewQueueRequest): boolean {
  if (entry.kind !== "md") return true;
  if (request.sourceUrl === undefined || entry.sourceUrl === undefined) return true;
  const reqNorm = normalizeExternalImageUrl(request.sourceUrl);
  const entryNorm = normalizeExternalImageUrl(entry.sourceUrl);
  return entryNorm === reqNorm || entry.image.src === request.image.src;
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
          entry.matchKey === request.matchKey &&
          (request.kind !== "md" || compatibleMarkdownSource(entry, request)),
      );
      if (idx < 0 && request.kind === "md") {
        const reqNorm = request.sourceUrl !== undefined ? normalizeExternalImageUrl(request.sourceUrl) : undefined;
        idx = queue.entries.findIndex(
          (entry) =>
            entry.messageId === request.messageId &&
            entry.kind === "md" &&
            ((reqNorm !== undefined && entry.sourceUrl !== undefined && normalizeExternalImageUrl(entry.sourceUrl) === reqNorm) ||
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
