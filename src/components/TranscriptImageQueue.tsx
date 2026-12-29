import { useCallback, useMemo, useState, type ReactNode } from "react";
import { fromMarkdown, type Options as MarkdownParseOptions } from "mdast-util-from-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

import { splitTranscriptCitations } from "@/lib/citations";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { markdownImageName, markdownImageOpenUrl } from "@/lib/markdown-image";
import { isWorkingFile, mediaFile, mediaFileName, type MediaMessage } from "@/lib/media-card";
import { isLiveReply } from "@/state/live-reply";
import type { Message } from "@/state/store";
import { windowsPathDestinations } from "../../shared/markdown-windows-paths";
import { isPureLeakedSystemHarnessMessage, stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard.ts";

import { fileIdentity, splitMessageAttachments } from "./AttachmentGallery";
import {
  canonicalDownloadFilename,
  isExternalImageSource,
  messageImagePreviewUrl,
  previewImage,
  type PreviewImage,
} from "./AttachmentPreview";
import { chatUrlTransform, localFilePath, MARKDOWN_IMAGE, normalizeMathDelimiters } from "./ChatMarkdown";
import { screenFramePreview } from "./ScreenFrame";
import {
  normalizeExternalImageUrl,
  TranscriptImageQueueContext,
  type TranscriptImageEntry,
  type TranscriptImageQueueContextValue,
} from "./image-preview-queue-context";

const parseData: {
  micromarkExtensions?: MarkdownParseOptions["extensions"];
  fromMarkdownExtensions?: MarkdownParseOptions["mdastExtensions"];
} = {};
remarkGfm.call({ data: () => parseData }, { singleTilde: false });
remarkMath.call({ data: () => parseData });

const MARKDOWN_PARSE_OPTIONS: MarkdownParseOptions = {
  extensions: parseData.micromarkExtensions,
  mdastExtensions: [...(parseData.fromMarkdownExtensions ?? []), windowsPathDestinations],
};

interface MdastNode {
  type?: string;
  url?: string;
  identifier?: string;
  alt?: string | null;
  position?: { start?: { offset?: number } };
  children?: MdastNode[];
}

export function externalApprovalKey(url: string, messageId?: string): string {
  const normalized = normalizeExternalImageUrl(url);
  return messageId ? `${messageId}\u0000${normalized}` : normalized;
}

function appendAttachmentImages(
  entries: TranscriptImageEntry[],
  messageId: string,
  refs: ReadonlyArray<string | { path: string; name?: string; private?: boolean }>,
): void {
  const seen = new Set<string>();
  for (const reference of refs) {
    const path = typeof reference === "string" ? reference : reference.path;
    const identity = fileIdentity(path);
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (typeof reference !== "string" && !reference.private) continue;
    const name = typeof reference === "string" ? undefined : reference.name;
    const image = previewImage(path, name);
    if (!image) continue;
    entries.push({
      key: `attach:${messageId}:${identity}`,
      messageId,
      kind: "attach",
      matchKey: identity,
      image,
    });
  }
}

function appendMarkdownImages(
  entries: TranscriptImageEntry[],
  text: string,
  threadId: string,
  messageId: string,
  approvedExternal: ReadonlySet<string> | undefined,
  allowLocal: boolean,
): void {
  if (!text.includes(MARKDOWN_IMAGE)) return;
  const imageOffsets = new Map<number, number>();
  const normalizedText = normalizeMathDelimiters(text, imageOffsets);
  let tree: MdastNode;
  try {
    tree = fromMarkdown(normalizedText, MARKDOWN_PARSE_OPTIONS) as MdastNode;
  } catch {
    return;
  }
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MdastNode) => {
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const id = node.identifier.trim().toLowerCase();
      if (!definitions.has(id)) definitions.set(id, node.url);
    }
    if (node.children) {
      for (const child of node.children) collectDefinitions(child);
    }
  };
  collectDefinitions(tree);

  let ordinal = 0;
  const resolveUrl = (node: MdastNode): string | undefined => {
    if (node.type === "image" && typeof node.url === "string" && node.url) return node.url;
    if (node.type === "imageReference" && typeof node.identifier === "string") {
      return definitions.get(node.identifier.trim().toLowerCase());
    }
    return undefined;
  };
  const visit = (node: MdastNode, parentLinkUrl?: string) => {
    if (
      (node.type === "link" || node.type === "linkReference") &&
      node.children?.length === 1 &&
      (node.children[0]?.type === "image" || node.children[0]?.type === "imageReference")
    ) {
      const linkUrl = node.type === "link"
        ? (typeof node.url === "string" ? node.url : undefined)
        : (typeof node.identifier === "string" ? definitions.get(node.identifier.trim().toLowerCase()) : undefined);
      visit(node.children[0], linkUrl ?? parentLinkUrl);
      return;
    }
    const rawUrl = resolveUrl(node);
    if (rawUrl && chatUrlTransform(rawUrl, "src")) {
      const shiftedOffset = node.position?.start?.offset;
      const offset = shiftedOffset === undefined ? undefined : (imageOffsets.get(shiftedOffset) ?? shiftedOffset);
      const filePath = localFilePath(rawUrl) ?? undefined;
      const altText = typeof node.alt === "string" ? node.alt : undefined;
      const openUrl = markdownImageOpenUrl(parentLinkUrl ?? rawUrl);
      let image: PreviewImage | null = null;
      let storedSourceUrl = rawUrl;
      if (filePath) {
        if (allowLocal && typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) {
          const name = markdownImageName(rawUrl, altText);
          const src = messageImagePreviewUrl({ threadId, messageId }, offset);
          image = {
            src,
            name,
            openUrl,
            downloadUrl: src,
            downloadName: canonicalDownloadFilename({ fallback: name, source: filePath }),
          };
        }
      } else if (isExternalImageSource(rawUrl)) {
        const normalizedUrl = normalizeExternalImageUrl(rawUrl);
        if (
          approvedExternal &&
          (approvedExternal.has(normalizedUrl) ||
            approvedExternal.has(rawUrl) ||
            approvedExternal.has(externalApprovalKey(normalizedUrl, messageId)))
        ) {
          const name = markdownImageName(normalizedUrl, altText);
          image = { src: normalizedUrl, name, openUrl };
          storedSourceUrl = normalizedUrl;
        }
      }
      if (image) {
        const suffix = offset !== undefined ? String(offset) : `ord:${ordinal}`;
        ordinal += 1;
        entries.push({
          key: `md:${messageId}:${suffix}`,
          messageId,
          kind: "md",
          matchKey: offset === undefined ? "" : String(offset),
          sourceUrl: storedSourceUrl,
          image,
        });
      }
    }
    if (node.children) {
      for (const child of node.children) visit(child);
    }
  };
  visit(tree);
}

/** Collect every previewable image in a thread's transcript in visual reading order. */
export function collectTranscriptImages(
  threadId: string,
  messages: readonly Message[],
  approvedExternal?: ReadonlySet<string>,
): TranscriptImageEntry[] {
  const entries: TranscriptImageEntry[] = [];
  for (const m of messages) {
    if (m.kind === "screen") {
      if (m.hasImage || m.png) {
        entries.push({
          key: `screen:${m.id}`,
          messageId: m.id,
          kind: "screen",
          matchKey: m.id,
          image: screenFramePreview({ threadId, messageId: m.id }, m.mime),
        });
      }
      continue;
    }
    if (m.media) {
      const file = mediaFile(m as MediaMessage);
      if (file?.kind === "image") {
        const baseImage = previewImage(file.path, mediaFileName(m.media));
        if (baseImage) {
          const name = isWorkingFile(m.media) ? (m.media.savedAs ?? m.media.prompt) : baseImage.name;
          entries.push({
            key: `media:${m.id}`,
            messageId: m.id,
            kind: "media",
            matchKey: m.id,
            image: name === baseImage.name ? baseImage : { ...baseImage, name },
          });
        }
      }
      continue;
    }
    if (m.kind === "activity") {
      if (m.handoff && m.attachments?.length) {
        const attached = splitMessageAttachments(m.attachments);
        appendAttachmentImages(entries, m.id, attached.images);
      }
      continue;
    }
    if (m.kind !== "text" || m.publishedPage || m.template) continue;
    const rawText = m.text ?? "";
    const isUser = m.role === "user" && !m.from && !m.peerAsk && !m.roomRequest;
    if (isUser) {
      // User bubbles render text through ThreadRefText rather than ChatMarkdown, so only actual attachments are previewable.
      const cited = rawText ? splitTranscriptCitations(rawText) : null;
      const attached = splitTranscriptAttachments(cited?.display ?? rawText);
      if (attached.images.length > 0) {
        appendAttachmentImages(entries, m.id, attached.images);
      }
      continue;
    }
    if (isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length) continue;
    const botText = stripLeakedSystemHarnessMessages(rawText);
    const live = isLiveReply(m);
    if (botText) {
      appendMarkdownImages(entries, botText, threadId, m.id, approvedExternal, !live);
    }
    if (!live && m.attachments?.length) {
      const attached = splitMessageAttachments(m.attachments);
      if (attached.images.length > 0) {
        appendAttachmentImages(entries, m.id, attached.images);
      }
    }
  }
  return entries;
}

export function TranscriptImageQueueProvider({
  threadId,
  messages,
  children,
}: {
  threadId: string;
  messages: readonly Message[];
  children?: ReactNode;
}) {
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  const [approvedExternal, setApprovedExternal] = useState<Set<string>>(() => new Set());
  if (prevThreadId !== threadId) {
    setPrevThreadId(threadId);
    if (approvedExternal.size > 0) setApprovedExternal(new Set());
  }

  const approveExternal = useCallback((url: string, messageId?: string) => {
    const key = externalApprovalKey(url, messageId);
    setApprovedExternal((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }, []);

  const isExternalApproved = useCallback(
    (url: string, messageId?: string) => approvedExternal.has(externalApprovalKey(url, messageId)),
    [approvedExternal],
  );

  const entries = useMemo(
    () => collectTranscriptImages(threadId, messages, approvedExternal),
    [threadId, messages, approvedExternal],
  );

  const value = useMemo<TranscriptImageQueueContextValue>(
    () => ({ entries, approveExternal, isExternalApproved }),
    [entries, approveExternal, isExternalApproved],
  );

  return (
    <TranscriptImageQueueContext.Provider value={value}>
      {children}
    </TranscriptImageQueueContext.Provider>
  );
}
