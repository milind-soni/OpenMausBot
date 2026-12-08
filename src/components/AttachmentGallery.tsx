// Security: local files and videos load only after an explicit action, through the server's exact-message file
// authorization.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ChevronDown, ChevronUp, Download, Film, LoaderCircle, Maximize2, Music, PanelRight, Play, X } from "lucide-react";
import { attachmentBasename, PREVIEW_MAX_BYTES, type TranscriptFileAttachment, type TranscriptImageAttachment } from "@/lib/composer-attachments";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { windowsPathDestinations } from "../../shared/markdown-windows-paths";
import { decodedLinkPath, localFilePath } from "./ChatMarkdown";
import {
  AttachedFileChip,
  LazyAttachmentPreviewDialog,
  AttachmentThumbnail,
  previewImage,
  requestMessageFile,
  safeDownloadFilename,
  type MessageAttachmentContext,
  type PreviewImage,
} from "./AttachmentPreview";
import { FileKindDot } from "./FileTypeIcon";
import { useRevealOriginalMenu } from "./RevealOriginalMenu";
import { WhatChangedButton } from "./WhatChangedButton";
import { useEditSources } from "@/lib/use-edit-sources";
import { claimVideo, ensureVideo, hostVideo, lastStill, openingVideo, requestPlay, shownIn, useVideoEntry, videoEntry } from "./media-pane/media-element";
import { speaker } from "@/lib/tts";
import { videoKey } from "./media-pane/media-item";
import { useBesideFits, useMediaBesideChat } from "./media-pane/open-media";

export interface GalleryFile extends TranscriptFileAttachment {
  linked?: boolean;
  shownPath?: string;
  /** The message that holds this file, when the gallery draws files of several. */
  message?: MessageAttachmentContext;
}

type MarkdownNode = {
  type: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
};

export function fileIdentity(path: string): string {
  // Presentation deduplication only, never an authorization check.
  if (/^file:\/\//i.test(path)) return localFilePath(path) ?? path;
  return decodedLinkPath(path);
}

export function collectMessageFiles(text: string, existingPaths: readonly string[] = []): GalleryFile[] {
  const tree: MarkdownNode = fromMarkdown(text, { mdastExtensions: [windowsPathDestinations] });
  const definitions = new Map<string, string>();
  const links: MarkdownNode[] = [];
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if (node.type === "link" || node.type === "linkReference") {
      if (!node.children?.some((child) => child.type === "image" || child.type === "imageReference")) links.push(node);
    }
    if (node.children) pending.push(...[...node.children].reverse());
  }
  return linkedFiles(links.map((node) => node.url ?? (node.identifier ? definitions.get(node.identifier) : undefined)), existingPaths);
}

/** The local files among link targets, as their chips show them, once each; never one of `existingPaths`. */
export function linkedFiles(hrefs: ReadonlyArray<string | undefined>, existingPaths: readonly string[] = []): GalleryFile[] {
  const seen = new Set(existingPaths.map(fileIdentity));
  return hrefs.flatMap((href) => {
    const path = localFilePath(href);
    if (!path || !href) return [];
    const identity = fileIdentity(href);
    if (seen.has(identity)) return [];
    seen.add(identity);
    // Security: send the authored spelling; the server owns the one decode at its authorization boundary.
    return [{ path: href, shownPath: identity, name: safeDownloadFilename(attachmentBasename(identity)), linked: true }];
  });
}

export function isVideoAttachment(path: string): boolean {
  return /\.(?:mp4|m4v|webm|mov)$/i.test(fileIdentity(path));
}

export function isAudioAttachment(path: string): boolean {
  return /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(fileIdentity(path));
}

type MessageAttachmentEntry = { path: string; kind?: string; name?: string; source?: string };
/** A bot's attach-file copy path -> the original it was copied from, for the desktop app's Show in Finder / folder. */
export type AttachmentOriginals = Readonly<Record<string, string>>;
const originalOf = (originals: AttachmentOriginals | undefined, path: string) => originals && Object.hasOwn(originals, path) ? originals[path] : undefined;
const NO_GENERATED_ATTACHMENTS: readonly MessageAttachmentEntry[] = [];

export function splitMessageAttachments(attachments: readonly MessageAttachmentEntry[] = NO_GENERATED_ATTACHMENTS): { images: string[]; files: GalleryFile[]; originals: AttachmentOriginals } {
  const images: string[] = [];
  const files: GalleryFile[] = [];
  const originals: Record<string, string> = {};
  for (const attachment of attachments) {
    if (attachment.source && (attachment.kind === "file" || attachment.kind === "image")) originals[attachment.path] = attachment.source;
    if (attachment.kind === "file") files.push({ path: attachment.path, name: attachment.name || attachmentBasename(attachment.path), private: true });
    else if (attachment.kind === "image" || attachment.kind === undefined) images.push(attachment.path);
  }
  return { images, files, originals };
}

export function replyAttachmentGroup(text: string, attachments: readonly MessageAttachmentEntry[] = NO_GENERATED_ATTACHMENTS): {
  images: string[];
  files: GalleryFile[];
  delivered: Record<string, string>;
  originals: AttachmentOriginals;
} {
  const attached = splitMessageAttachments(attachments);
  const links = collectMessageFiles(text);
  const linkedNames = new Set(links.map((link) => link.name));
  const delivered: Record<string, string> = {};
  const files: GalleryFile[] = [];
  const deliveredNames = new Map<string, number>();
  for (const file of attached.files) deliveredNames.set(file.name, (deliveredNames.get(file.name) ?? 0) + 1);
  for (const file of attached.files) {
    if (linkedNames.has(file.name) && deliveredNames.get(file.name) === 1) delivered[file.name] = file.path;
    else files.push(file);
  }
  const taken = new Set([...attached.images, ...attached.files.map((file) => file.path)].map(fileIdentity));
  for (const link of links) {
    if (Object.hasOwn(delivered, link.name) || taken.has(fileIdentity(link.path))) continue;
    if (isVideoAttachment(link.path) || isAudioAttachment(link.path)) files.push(link);
  }
  return { images: attached.images, files, delivered, originals: attached.originals };
}

/** A reply's attachments as its bubble draws them; one that is not `settled` (the person's own, or still arriving) has
 * no linked files and no group yet. */
export function useReplyAttachments(text: string, attachments: readonly MessageAttachmentEntry[] | undefined, settled: boolean) {
  const attached = useMemo(() => splitMessageAttachments(attachments), [attachments]);
  const linkedFiles = useMemo(
    () => settled ? [...attached.files, ...collectMessageFiles(text, [...attached.images, ...attached.files.map((file) => file.path)])] : [],
    [settled, text, attached],
  );
  const group = useMemo(() => settled && text.trim() ? replyAttachmentGroup(text, attachments) : null, [settled, text, attachments]);
  return { attached, linkedFiles, group };
}

export function MessageAttachmentGallery({ text, attachments = NO_GENERATED_ATTACHMENTS, message, eager, className }: {
  text: string;
  attachments?: readonly MessageAttachmentEntry[];
  message: MessageAttachmentContext;
  eager?: boolean;
  className?: string;
}) {
  const attached = useMemo(() => splitMessageAttachments(attachments), [attachments]);
  const files = useMemo(
    () => [...attached.files, ...collectMessageFiles(text, [...attached.images, ...attached.files.map((file) => file.path)])],
    [text, attached],
  );
  return <AttachmentGallery images={attached.images} files={files} originals={attached.originals} message={message} eager={eager} className={className} />;
}

const MEDIA_STALL_MS = 15_000;
const MEDIA_STALL_RETRIES = 2;

/**
 * A proxy or tailnet hiccup can leave a response open with no bytes moving, which would spin "Loading" forever.
 * Abort an attempt after a quiet stretch and start a fresh request; the caller's signal still cancels everything.
 */
async function withStallRetry<T>(
  signal: AbortSignal,
  unavailable: string,
  load: (signal: AbortSignal, progress: () => void) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const controller = new AbortController();
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progress = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; controller.abort(); }, MEDIA_STALL_MS);
    };
    const forward = () => controller.abort();
    signal.addEventListener("abort", forward, { once: true });
    progress();
    try {
      return await load(controller.signal, progress);
    } catch (reason) {
      if (!stalled || signal.aborted) throw reason;
      if (attempt >= MEDIA_STALL_RETRIES) throw new Error(unavailable);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", forward);
    }
  }
}

const VIDEO_MIMES = ["video/mp4", "video/webm", "video/quicktime", "video/x-m4v"];

/** Security: the server's MIME is required as well as the filename, so arbitrary bytes never become UI. */
export function loadMessageVideo(
  file: GalleryFile,
  message: MessageAttachmentContext,
  signal: AbortSignal,
): Promise<Blob | string> {
  return withStallRetry(signal, t("attach.videoUnavailable"), (attempt, progress) => readMessageVideo(file, message, attempt, progress));
}

/** The link a clip plays from without being downloaded first; null when this server has none for it. */
export async function messageVideoLink(file: GalleryFile, message: MessageAttachmentContext, signal: AbortSignal): Promise<string | null> {
  const response = await requestMessageFile(file.path, message, signal, { mediaLink: true });
  if (response.headers.get("x-openmausbot-media") !== "1") {
    await response.body?.cancel();
    return null;
  }
  return messageMediaLink(await response.json().catch(() => null), message, VIDEO_MIMES, t("attach.videoUnavailable"));
}

async function readMessageVideo(
  file: GalleryFile,
  message: MessageAttachmentContext,
  signal: AbortSignal,
  progress: () => void,
): Promise<Blob | string> {
  const response = await requestMessageFile(file.path, message, signal, { mediaLink: true });
  progress();
  if (response.headers.get("x-openmausbot-media") === "1") return messageMediaLink(await response.json().catch(() => null), message, VIDEO_MIMES, t("attach.videoUnavailable"));
  const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!mime || !VIDEO_MIMES.includes(mime)) {
    await response.body?.cancel();
    throw new Error(t("attach.videoUnavailable"));
  }
  const declared = Number(response.headers.get("content-length"));
  if (declared > PREVIEW_MAX_BYTES) {
    await response.body?.cancel();
    throw previewTooLarge(declared);
  }
  // Keep this bounded even if a reverse proxy omits Content-Length.
  const reader = response.body?.getReader();
  if (!reader) throw new Error(t("attach.videoUnavailable"));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      // Bytes read so far are not the file size, so this says only the preview limit; still no Retry.
      if (size > PREVIEW_MAX_BYTES) throw Object.assign(new Error(t("attach.fileTooLarge")), { code: "file_too_large" });
      chunks.push(new Uint8Array(value));
      progress();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return new Blob(chunks, { type: mime });
}

/** Security: only this message's own file route, never a URL the response could point anywhere else. */
function messageMediaLink(body: unknown, message: MessageAttachmentContext, mimes: readonly string[], unavailable: string): string {
  const { url, mime } = (body ?? {}) as { url?: unknown; mime?: unknown };
  const route = `/api/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.messageId)}/file?media=`;
  if (typeof url !== "string" || !url.startsWith(route) || !/^[\w-]+$/.test(url.slice(route.length))
    || typeof mime !== "string" || !mimes.includes(mime)) {
    throw new Error(unavailable);
  }
  return url;
}

function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 102.4)) / 10} MB`;
}

/** Only the inline player reads the whole file into memory; the download below still saves it. */
export function previewTooLarge(bytes: number): Error {
  const message = t("attach.previewTooLarge", { size: megabytes(bytes), limit: megabytes(PREVIEW_MAX_BYTES) });
  return Object.assign(new Error(message), { code: "file_too_large" });
}

/**
 * A clip in a message. Nothing loads until the person asks (security: see the top of this file). Clicking the card opens
 * the clip beside the chat (or in full view where it cannot go beside), playing; the small play button plays it here
 * instead. Wherever it plays it is the same <video> (media-element.ts), so moving it between the card, the pane and the
 * full view never reloads it, never shows a black frame and never drops its sound; the card shows the frame it left on.
 * A paused clip scrolled well out of view gives back its decoder and memory, keeping its place for the next play.
 *
 * A clip a bot made (`firstFrame`: the link it streams from) shows its own first frame on screen before any click,
 * in the same element that then plays in the card or the pane: one element, one request. `bare` fills its parent
 * (a media card's tile) without the card's own frame and file line.
 */
export function VideoAttachment({ file, message, firstFrame, bare = false }: { file: GalleryFile; message: MessageAttachmentContext; firstFrame?: string; bare?: boolean }) {
  const key = videoKey(message, file.path);
  const entry = useVideoEntry(key);
  const [inline, setInline] = useState(false);
  // A first frame shown on its own is a picture until the person plays it.
  const [touched, setTouched] = useState(false);
  const focusVideo = useRef(false);
  const card = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const besideChat = useMediaBesideChat();
  const besideFits = useBesideFits(card);
  const hostedHere = Boolean(entry && slot.current && shownIn(entry) === slot.current);
  const elsewhere = Boolean(entry && entry.hosts.length > 0 && !hostedHere);

  useLayoutEffect(() => {
    if (!inline || !slot.current || !videoEntry(key)) return;
    const unhost = hostVideo(key, slot.current, "card");
    if (focusVideo.current) { focusVideo.current = false; videoEntry(key)?.video.focus({ preventScroll: true }); }
    return unhost;
  }, [inline, key, entry === undefined]);
  // Released elsewhere (the pane closed on a clip that never played here, or the card scrolled away): back to the card.
  useEffect(() => { if (inline && !entry) setInline(false); }, [inline, entry]);
  // Off screen, a clip shown only here gives back its decoder, but only when it is idle: paused, with no play asked for.
  // Whether the card is on screen is remembered, so a clip paused (or handed back here) after it scrolled away still goes.
  const offScreen = useRef(false);
  const releaseIfIdle = useCallback(() => {
    const now = videoEntry(key);
    if (offScreen.current && now && now.video.paused && !now.playWhenReady && now.hosts.length === 1 && now.hosts[0].container === slot.current) setInline(false);
  }, [key]);
  useEffect(() => {
    const element = card.current;
    if (!element || typeof IntersectionObserver !== "function") return;
    const watch = new IntersectionObserver(([seen]) => {
      offScreen.current = !seen?.isIntersecting;
      releaseIfIdle();
      if (!offScreen.current) showFirstFrame();
    }, { rootMargin: "600px 0px" });
    watch.observe(element);
    return () => watch.disconnect();
    // showFirstFrame reads only the link and the clip's key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [releaseIfIdle, firstFrame]);
  useEffect(releaseIfIdle, [releaseIfIdle, entry?.playing, entry?.playWhenReady, entry?.hosts]);

  // The frame shown before any click comes from the link the card already has (#t asks for a frame just past the start,
  // which every engine paints once the metadata is in); playing later reuses this element.
  const showFirstFrame = () => {
    if (!firstFrame || videoEntry(key)) return;
    const link = firstFrame.includes("#") ? firstFrame : `${firstFrame}#t=0.1`;
    ensureVideo(key, file, message, () => Promise.resolve(link));
    setInline(true);
  };
  const start = () => {
    ensureVideo(key, file, message, firstFrame ? () => Promise.resolve(firstFrame) : loadMessageVideo);
    requestPlay(key);
  };
  const playHere = () => {
    setTouched(true);
    start();
    focusVideo.current = true;
    // Already a place for it (it played here before going beside): take it back now; the pane shows a way to reclaim it.
    if (inline) claimVideo(key, "card");
    setInline(true);
  };
  const openElsewhere = (opener: HTMLElement, full: boolean, play: boolean) => {
    const opening = { kind: "video" as const, file, message, poster: lastStill(key) };
    const playing = entry ? !entry.video.paused : false;
    openingVideo(key);
    if (!besideChat(opening, opener, full)) { playHere(); return; }
    if (play && !playing) start();
    else ensureVideo(key, file, message, firstFrame ? () => Promise.resolve(firstFrame) : loadMessageVideo);
    // The pane may already be open on this clip: the button names the viewer, so the viewer takes it.
    claimVideo(key, "viewer");
  };
  const close = () => {
    videoEntry(key)?.video.pause();
    setTouched(false);
    setInline(Boolean(firstFrame));
    requestAnimationFrame(() => playButton.current?.focus());
  };

  const still = lastStill(key);
  // Covered: the clip is not playing in this card (it is elsewhere, or it is only showing its first frame here).
  const cover = !hostedHere || (Boolean(firstFrame) && !touched && !entry?.playing);
  const framed = Boolean(still) || (hostedHere && entry?.status === "ready");
  const failed = entry?.status === "error";
  const loading = entry?.status === "loading" && (hostedHere || inline);
  const label = failed && !entry?.tooLarge ? t("chat.retry") : elsewhere ? t("media.inViewer") : t("media.openVideo");
  return (
    <div ref={card} className={cn("min-w-0 overflow-hidden", bare ? "absolute inset-0 flex flex-col" : "rounded-xl border border-hairline/40 bg-inset/40")} onPointerEnter={() => { if (!entry) void import("./media-pane/MediaPaneContent"); }}>
      <div className={cn("relative flex items-center justify-center overflow-hidden", bare ? "min-h-0 flex-1" : "aspect-[4/3] bg-inset")}>
        {still && !hostedHere && <img src={still} alt="" aria-hidden="true" draggable={false} className="pointer-events-none absolute inset-0 m-auto max-h-full max-w-full object-contain" />}
        <div ref={slot} className={cn("relative flex size-full items-center justify-center", !hostedHere && "hidden")} />
        {loading && !still && (
          <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-ink-secondary">
            <LoaderCircle size={20} className="animate-spin motion-reduce:animate-none" /> {t("attach.videoLoading")}
          </div>
        )}
        {failed && entry?.undecodable && entry.source ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-inset p-3 text-center">
            <Film size={24} className="text-ink-tertiary" aria-hidden="true" />
            <p role="alert" className="text-[12px] text-ink-secondary">{entry.error}</p>
            <a href={entry.source} download={file.name} aria-label={t("attach.downloadAria", { name: file.name })}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-accent-text hover:bg-ink/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
              <Download size={14} aria-hidden="true" />{t("attach.download")}
            </a>
          </div>
        ) : (cover || failed) && (
          <button
            type="button"
            disabled={Boolean(entry?.tooLarge)}
            onClick={(event) => {
              if (failed) { ensureVideo(key, file, message, loadMessageVideo); return; }
              openElsewhere(event.currentTarget, false, true);
            }}
            aria-label={failed ? t("chat.retry") : t("media.openVideoAria", { name: file.name })}
            className={cn(
              "absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60 disabled:cursor-default",
              framed ? "bg-black/20 text-white hover:bg-black/30" : "text-ink-secondary hover:bg-raised/60 hover:text-ink",
            )}
          >
            <span className={cn("flex size-11 items-center justify-center rounded-full", framed ? "bg-black/45" : "bg-panel/80")}><Play size={20} fill="currentColor" aria-hidden="true" /></span>
            <span className="text-[12px] font-medium [text-shadow:0_1px_2px_rgb(0_0_0/0.25)]">{label}</span>
            {!failed && !elsewhere && !framed && <span className="text-[11px]">{t("attach.videoHintStreams")}</span>}
          </button>
        )}
        {cover && !failed && !entry?.undecodable && (
          <button ref={playButton} type="button" aria-label={t("media.playHereAria", { name: file.name })} title={t("media.playHere")} onClick={playHere}
            className="absolute bottom-2 start-2 flex h-7 items-center gap-1 rounded-full bg-panel/90 ps-2 pe-2.5 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
            <Play size={11} fill="currentColor" aria-hidden="true" /> {t("media.playHere")}
          </button>
        )}
        <div className="absolute end-2 top-2 z-10 flex items-center gap-1">
          {!entry?.tooLarge && !entry?.undecodable && (
            <>
              {besideFits && (
                <button type="button" aria-label={t("media.openBesideAria", { name: file.name })} title={t("media.showBeside")} onClick={(event) => openElsewhere(event.currentTarget, false, false)}
                  className="flex size-7 items-center justify-center rounded-full bg-panel/90 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
                  <PanelRight size={14} />
                </button>
              )}
              <button type="button" aria-label={t("media.fullViewAria", { name: file.name })} title={t("media.fullView")} onClick={(event) => openElsewhere(event.currentTarget, true, false)}
                className="flex size-7 items-center justify-center rounded-full bg-panel/90 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
                <Maximize2 size={13} />
              </button>
            </>
          )}
          {!cover && (
            <button type="button" aria-label={t("attach.closeVideo")} onClick={close} className="flex size-7 items-center justify-center rounded-full bg-panel/90 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
              <X size={14} />
            </button>
          )}
        </div>
        {!framed && cover && <Film size={13} className="pointer-events-none absolute start-2 top-2 text-ink-secondary/50" />}
      </div>
      {failed && !entry?.undecodable && <p role="alert" className="px-3 py-2 text-[11px] text-danger">{entry?.error}</p>}
      {!bare && <AttachedFileChip file={file} linked={file.linked} message={message} className="max-w-none rounded-none border-0 border-t border-hairline/30 bg-transparent" />}
    </div>
  );
}

const AUDIO_MIMES = ["audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/opus", "audio/flac", "audio/x-flac"];

export function loadMessageAudio(
  file: GalleryFile,
  message: MessageAttachmentContext,
  signal: AbortSignal,
): Promise<Blob | string> {
  return withStallRetry(signal, t("attach.audioUnavailable"), (attempt, progress) => readMessageAudio(file, message, attempt, progress));
}

async function readMessageAudio(
  file: GalleryFile,
  message: MessageAttachmentContext,
  signal: AbortSignal,
  progress: () => void,
): Promise<Blob | string> {
  // A server that links only videos answers 415; it still sends the bytes to a plain request.
  const response = await requestMessageFile(file.path, message, signal, { mediaLink: true }).catch((reason: unknown) => {
    if ((reason as { status?: unknown } | null)?.status !== 415) throw reason;
    return requestMessageFile(file.path, message, signal);
  });
  progress();
  if (response.headers.get("x-openmausbot-media") === "1") return messageMediaLink(await response.json().catch(() => null), message, AUDIO_MIMES, t("attach.audioUnavailable"));
  const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!mime || !AUDIO_MIMES.includes(mime)) {
    await response.body?.cancel();
    throw new Error(t("attach.audioUnavailable"));
  }
  const declared = Number(response.headers.get("content-length"));
  if (declared > PREVIEW_MAX_BYTES) {
    await response.body?.cancel();
    throw new Error(t("attach.fileTooLarge"));
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(t("attach.audioUnavailable"));
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PREVIEW_MAX_BYTES) throw new Error(t("attach.fileTooLarge"));
      chunks.push(new Uint8Array(value));
      progress();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return new Blob(chunks, { type: mime });
}

function AudioAttachment({ file, message }: { file: GalleryFile; message: MessageAttachmentContext }) {
  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  // A sound file is one more voice in the chat: playing it pauses a clip, a voice note or read-aloud, and they pause it.
  const releaseVoice = useRef<(() => void) | null>(null);
  const giveBackVoice = () => { releaseVoice.current?.(); releaseVoice.current = null; };
  useEffect(() => () => { request.current?.abort(); releaseVoice.current?.(); }, []);
  useEffect(() => () => { if (src?.startsWith("blob:")) URL.revokeObjectURL(src); }, [src]);

  const load = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      const source = await loadMessageAudio(file, message, controller.signal);
      if (!controller.signal.aborted) setSrc(typeof source === "string" ? source : URL.createObjectURL(source));
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : t("attach.audioUnavailable"));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (request.current === controller) request.current = null;
    }
  };

  return (
    <div className="inline-flex w-72 max-w-full flex-col gap-1.5 rounded-2xl border border-hairline/30 bg-inset/60 px-3 py-2.5 text-left">
      <div className="flex items-center gap-2">
        {src ? <Music size={14} className="shrink-0 text-accent" aria-hidden="true" />
          : (
            <button type="button" disabled={loading} onClick={() => void load()} aria-label={t("attach.previewAudio", { name: file.name })}
              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent transition-colors hover:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-wait">
              {loading ? <LoaderCircle size={14} className="animate-spin" /> : <Play size={13} fill="currentColor" />}
            </button>
          )}
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title={file.name}>{file.name}</span>
        {src && <a href={src} download={file.name} aria-label={t("attach.saveAria", { name: file.name })} title={t("attach.saveAria", { name: file.name })}
          className="shrink-0 rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"><Download size={14} /></a>}
      </div>
      {src && !error && <audio src={src} controls autoPlay preload="metadata" onPlay={(event) => { const audio = event.currentTarget; giveBackVoice(); releaseVoice.current = speaker.claimExternalVoice(() => audio.pause()); }} onPause={giveBackVoice} onEnded={giveBackVoice} aria-label={t("attach.previewAudio", { name: file.name })} onError={() => { setSrc(null); setError(t("attach.audioUnavailable")); }} className="h-9 w-full" />}
      {error && <p role="alert" className="text-[11px] text-danger">{error}</p>}
    </div>
  );
}

type GalleryItem = { key: string; source?: string } & (
  | { kind: "image"; image: PreviewImage }
  | { kind: "video" | "audio" | "file"; file: GalleryFile }
);

const BENEATH_LIMIT = 6;
const FILES_CARD = "rounded-xl bg-app p-3 ring-[0.5px] ring-edge";

/** Several attach_file lines of one turn as one card. Security: each file keeps its own message for the server's exact-message authorization. */
export function AttachedFilesCard({ threadId, messages, eager }: { threadId: string; messages: ReadonlyArray<{ id: string; attachments?: readonly MessageAttachmentEntry[] }>; eager?: boolean }) {
  const all = useMemo(() => {
    const parts = messages.map((message) => ({ ...splitMessageAttachments(message.attachments), message: { threadId, messageId: message.id } }));
    return {
      images: parts.flatMap((part) => part.images),
      files: parts.flatMap((part) => part.files.map((file) => ({ ...file, message: part.message }))),
      originals: Object.assign({}, ...parts.map((part) => part.originals)) as AttachmentOriginals,
    };
  }, [threadId, messages]);
  return <AttachmentGallery {...all} message={{ threadId, messageId: messages[0]!.id }} eager={eager} beneath card />;
}

export function AttachmentGallery({ images = [], files = [], originals, message, eager = false, beneath = false, card = false, className }: {
  images?: Array<string | TranscriptImageAttachment>;
  files?: GalleryFile[];
  originals?: AttachmentOriginals;
  message?: MessageAttachmentContext;
  eager?: boolean;
  beneath?: boolean;
  /** With `beneath`: everything sits inside the files card, under its count. */
  card?: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<PreviewImage | null>(null);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const result: GalleryItem[] = [];
    for (const reference of images) {
      const path = typeof reference === "string" ? reference : reference.path;
      const key = fileIdentity(path);
      if (seen.has(key)) continue;
      seen.add(key);
      const image = typeof reference === "string" || reference.private
        ? previewImage(path, typeof reference === "string" ? undefined : reference.name)
        : null;
      const source = originalOf(originals, path);
      if (image) result.push({ key, source, kind: "image", image });
      else result.push({ key, source, kind: "file", file: typeof reference === "string" ? { path, name: attachmentBasename(path) } : reference });
    }
    for (const file of files) {
      const key = fileIdentity(file.path);
      if (seen.has(key)) continue;
      seen.add(key);
      const trusted = Boolean(message && (file.private || file.linked));
      const source = originalOf(originals, file.path) ?? (message && file.linked ? key : undefined);
      result.push({ key, source, kind: trusted && isVideoAttachment(file.path) ? "video" : trusted && isAudioAttachment(file.path) ? "audio" : "file", file });
    }
    return result;
  }, [images, files, originals, message]);
  const reveal = useRevealOriginalMenu();
  const edits = useEditSources(message, files);
  const besideChat = useMediaBesideChat();
  if (!items.length) return null;
  const limit = beneath ? BENEATH_LIMIT : 4;
  const shown = expanded ? items : items.slice(0, limit);
  const media = shown.filter((item) => item.kind === "image" || item.kind === "video");
  const documents = shown.filter((item) => item.kind === "file" || item.kind === "audio");
  const previews = items.flatMap((item) => item.kind === "image" ? [item.image] : []);
  const label = items.length === 1 ? t("attach.gallerySingle") : t("attach.galleryCount", { count: items.length });
  const openImage = (image: PreviewImage, opener: HTMLElement, full = false) => {
    if (!besideChat({ kind: "image", image, images: previews, message }, opener, full)) setSelected(image);
  };
  const dialog = selected && previews.some((image) => image.src === selected.src) && (
    <LazyAttachmentPreviewDialog image={selected} images={previews} initialIndex={previews.findIndex((image) => image.src === selected.src)} onClose={() => setSelected(null)} />
  );

  if (beneath) {
    const thumbs = shown.filter((item) => item.kind === "image");
    const videos = shown.filter((item) => item.kind === "video");
    const rest = shown.filter((item) => item.kind === "file" || item.kind === "audio");
    const count = <div className="text-[12px] leading-4 text-ink-secondary">{t("attach.filesCount", { count: items.length })}</div>;
    return (
      <section aria-label={label} data-files-card={card ? "" : undefined} className={cn("mt-2.5 flex max-w-full flex-col items-start gap-2 text-start whitespace-normal", card && `mt-0 w-full max-w-[600px] gap-2.5 ${FILES_CARD}`, className)}>
        {card && count}
        {thumbs.length > 0 && (
          <div className="flex max-w-full flex-wrap gap-2">
            {thumbs.map((item) => item.kind === "image" && (
              <div key={item.key} className="min-w-0" title={item.image.name} {...reveal.targetProps(item.source)}>
                <AttachmentThumbnail key={item.image.src} image={item.image} eager={eager} onPreview={(opener) => openImage(item.image, opener)} onFull={(opener) => openImage(item.image, opener, true)} className="h-24 w-auto max-w-48 rounded-2xl border-0" />
              </div>
            ))}
          </div>
        )}
        {videos.length > 0 && message && (
          <div className={cn("grid w-[min(34rem,70vw)] max-w-full gap-2", videos.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
            {videos.map((item) => item.kind === "video" && (
              <span key={`${message.threadId}:${message.messageId}:${item.key}`} className="contents" {...reveal.targetProps(item.source)}><VideoAttachment file={item.file} message={item.file.message ?? message} /></span>
            ))}
          </div>
        )}
        {(rest.length > 0 || items.length > limit) && (
          <div data-files-card={card ? undefined : ""} className={card ? "contents" : cn("flex max-w-full flex-col gap-2.5", FILES_CARD)}>
            {!card && items.length > 1 && thumbs.length + videos.length === 0 && count}
            <div className="flex max-w-full flex-wrap items-start gap-1.5">
            {rest.map((item) => item.kind === "audio" && message
              ? <span key={`${message.threadId}:${message.messageId}:${item.key}`} className="contents" {...reveal.targetProps(item.source)}><AudioAttachment file={item.file} message={item.file.message ?? message} /></span>
              : item.kind === "file" && <span key={item.key} className="contents" {...reveal.targetProps(item.source)}><AttachedFileChip file={item.file} linked={item.file.linked} message={item.file.message ?? message} compact icon={<FileKindDot name={item.file.name} />} className="rounded-md bg-transparent ring-[0.5px] ring-edge [&>button]:rounded-md" />{message && edits.has(item.file.path) && <WhatChangedButton path={item.file.path} name={item.file.name} message={item.file.message ?? message} source={edits.get(item.file.path)!} compact />}</span>)}
            {items.length > limit && (
              <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className="inline-flex h-7 items-center rounded-full px-2.5 text-[13px] leading-none text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                {expanded ? t("attach.showLess") : t("attach.moreCount", { count: items.length - limit })}
              </button>
            )}
            </div>
          </div>
        )}
        {dialog}{reveal.menu}
      </section>
    );
  }

  return (
    <section aria-label={label} className={cn("mb-1.5 w-[min(34rem,70vw)] max-w-full space-y-1.5 text-left whitespace-normal", className)}>
      {media.length > 0 && (
        <div className={cn("grid gap-2", media.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
          {media.map((item) => item.kind === "image" ? (
            <div key={item.key} className="min-w-0" title={item.image.name} {...reveal.targetProps(item.source)}>
              <AttachmentThumbnail key={item.image.src} image={item.image} eager={eager} onPreview={(opener) => openImage(item.image, opener)} onFull={(opener) => openImage(item.image, opener, true)} className="max-h-72 rounded-2xl border-0 bg-transparent" />
            </div>
          ) : item.kind === "video" && message ? (
            <span key={`${message.threadId}:${message.messageId}:${item.key}`} className="contents" {...reveal.targetProps(item.source)}><VideoAttachment file={item.file} message={message} /></span>
          ) : null)}
        </div>
      )}
      {documents.length > 0 && (
        <div className="flex flex-col items-start gap-1.5">
          {documents.map((item) => item.kind === "audio" && message
            ? <span key={`${message.threadId}:${message.messageId}:${item.key}`} className="contents" {...reveal.targetProps(item.source)}><AudioAttachment file={item.file} message={message} /></span>
            : item.kind === "file" && <span key={item.key} className={message && edits.has(item.file.path) ? "flex max-w-full items-center gap-1" : "contents"} {...reveal.targetProps(item.source)}><AttachedFileChip file={item.file} linked={item.file.linked} message={message} className="max-w-none rounded-xl border-hairline/25 bg-transparent" />{message && edits.has(item.file.path) && <WhatChangedButton path={item.file.path} name={item.file.name} message={message} source={edits.get(item.file.path)!} />}</span>)}
        </div>
      )}
      {items.length > limit && (
        <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className="flex min-h-8 items-center gap-1 rounded-lg px-1 py-1 text-[11px] text-ink-secondary transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {expanded ? t("attach.showLess") : t("attach.showMore", { count: items.length - limit })}
        </button>
      )}
      {dialog}{reveal.menu}
    </section>
  );
}
