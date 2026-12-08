import { Clapperboard, Download, Image as ImageIcon, ImageOff, Pencil, VideoOff } from "lucide-react";
import { use, useContext, useEffect, useMemo, useState } from "react";

import { messageVideoLink, VideoAttachment } from "@/components/AttachmentGallery";
import {
  AttachmentPreviewDialog, AttachmentThumbnail, previewImage, saveFailureText, useLocalFileSave,
  type MessageAttachmentContext, type PreviewImage,
} from "@/components/AttachmentPreview";
import { BOT_BUBBLE_FINISH } from "@/components/chat-bubble";
import { ChatRowsContext } from "@/components/ChatRows";
import { appendDraftAttachments } from "@/lib/drafts";
import { randomUuid } from "@/lib/random-uuid";
import { ChatBusyContext } from "@/components/MessageActions";
import { ShimmerPhrase } from "@/components/TurnPresence";
import { useNow } from "@/lib/cloud-work";
import { cn } from "@/lib/cn";
import { useMediaBesideChat } from "@/components/media-pane/open-media";
import { resolvePreviewQueue, useTranscriptImageQueue } from "@/components/image-preview-queue-context";
import { t } from "@/lib/i18n";
import { isClip, mediaFile, mediaFileName, mediaMeta, mediaPhase, mediaTileRatio, type MediaCard as Card, type MediaCardFile, type MediaMessage, type MediaPhase } from "@/lib/media-card";

type TranscriptRow = { id: string; kind: string; at: number; media?: Card; attachments?: ReadonlyArray<{ kind: string }> };
type Row = MediaMessage<TranscriptRow>;
type Made = Extract<Card, { status: "done" }>;

const TILE_GROUND = "bg-ink/[0.04]";

function makingLabel(card: Card): string {
  return card.tool === "generate_video" ? t("media.makingClip") : card.tool === "edit_image" ? t("media.editingImage") : t("media.makingImage");
}

/** Why a file was not made, in the server's own sentence when it gave one. */
function endedLabel(card: Card, phase: MediaPhase): string {
  const clip = isClip(card);
  if (phase === "stalled") return clip ? t("media.clipStalled") : t("media.imageStalled");
  return (card.status === "failed" && card.reason) || (clip ? t("media.clipFailed") : t("media.imageFailed"));
}

function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function madeImage(row: Row): PreviewImage | null {
  const file = mediaFile(row);
  return file?.kind === "image" ? previewImage(file.path, mediaFileName(row.media)) : null;
}

/** Puts a made image in this chat's message box, so the next message changes it or starts from it. */
function editInComposer(botId: string, threadId: string, file: MediaCardFile, name: string): void {
  appendDraftAttachments(`bot:${botId}:${threadId}`, [{ kind: "image", id: randomUuid(), path: file.path, name: `${name}.${file.mime.split("/")[1] ?? "png"}`, size: 0, mime: file.mime }]);
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus());
}

function cardWidth(ratio: number): string {
  return ratio > 1.2 ? "max-w-104" : ratio >= 0.9 ? "max-w-80" : "max-w-64";
}

/** A made clip: its own first frame on the tile (from the link it streams from), one element that then plays here or
 * opens beside the chat, like any clip in the chat (VideoAttachment, media-element.ts). */
function ClipPlayer({ clip, message }: { clip: MediaCardFile; message: MessageAttachmentContext }) {
  const file = useMemo(() => ({ path: clip.path, name: clip.name ?? "clip", private: true }), [clip]);
  // undefined: asking for a link that plays without downloading the clip; null: this server has none, so the person starts the download.
  const [link, setLink] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const request = new AbortController();
    messageVideoLink(file, message, request.signal).then(
      (source) => { if (!request.signal.aborted) setLink(source); },
      () => { if (!request.signal.aborted) setLink(null); },
    );
    return () => request.abort();
  }, [file, message.threadId, message.messageId]);
  if (link === undefined) return <Clapperboard size={20} className="text-ink-tertiary" aria-hidden="true" />;
  return <VideoAttachment file={file} message={message} firstFrame={link ?? undefined} bare />;
}

function DownloadClip({ clip, message }: { clip: MediaCardFile; message: MessageAttachmentContext }) {
  const save = useLocalFileSave(clip.path, clip.name, message);
  return (
    <>
      <button type="button" className="ui-button ui-button-sm shrink-0" disabled={save.state === "saving"} onClick={() => void save.save()}>
        <Download size={14} aria-hidden="true" />
        {save.state === "saving" ? t("attach.downloading") : save.state === "saved" ? t("attach.downloaded") : t("attach.download")}
      </button>
      {save.state === "failed" && <p role="alert" className="basis-full text-[12px] leading-4 text-danger">{saveFailureText(save)}</p>}
    </>
  );
}

/** A file that was not made takes a line or two, not a tile. */
function EndedLine({ card, phase }: { card: Card; phase: MediaPhase }) {
  const Icon = isClip(card) ? VideoOff : ImageOff;
  const label = endedLabel(card, phase);
  return (
    <div data-look="media-card" data-media-phase={phase} role="status" title={label}
      className={cn("flex w-fit max-w-full items-start gap-2 rounded-4xl bg-card px-3 py-2 text-[13px] leading-[18px] text-ink-secondary sm:max-w-136", BOT_BUBBLE_FINISH)}>
      <Icon size={14} className="mt-0.5 shrink-0 text-ink-tertiary" aria-hidden="true" />
      <span dir="auto" className="line-clamp-3 min-w-0">{label}</span>
    </div>
  );
}

/** One image or clip the person asked for, at the place in the reply where the bot started making it. */
export function MediaCard({ message, threadId }: { message: Row; threadId: string }) {
  const card = message.media;
  const phase = mediaPhase(card, use(ChatBusyContext));
  const clip = isClip(card);
  const now = useNow(phase === "making" && clip, 1000);
  const [dialogQueue, setDialogQueue] = useState<{ images: PreviewImage[]; initialIndex: number } | null>(null);
  const context = useMemo(() => ({ threadId, messageId: message.id }), [threadId, message.id]);
  const rows = useContext(ChatRowsContext);
  const besideChat = useMediaBesideChat();
  const transcriptQueue = useTranscriptImageQueue();
  if (phase === "failed" || phase === "stalled") return <EndedLine card={card} phase={phase} />;

  const ratio = mediaTileRatio(card);
  const made: Made | null = card.status === "done" ? card : null;
  const image = madeImage(message), file = mediaFile(message);
  const imageQueue = image ? resolvePreviewQueue(transcriptQueue, { messageId: message.id, kind: "media", matchKey: message.id, image }) : null;
  const Icon = clip ? Clapperboard : ImageIcon;
  const asked = clip ? [card.seconds !== undefined && t("media.seconds", { seconds: card.seconds }), card.aspect].filter(Boolean).join(" · ") : "";
  return (
    <figure data-look="media-card" data-media-phase={phase} className={cn("w-full overflow-hidden rounded-4xl bg-card text-ink", BOT_BUBBLE_FINISH, cardWidth(ratio))}>
      <div style={{ aspectRatio: String(ratio) }} className={cn("relative flex items-center justify-center overflow-hidden", TILE_GROUND)}>
        {image && imageQueue ? (
          <AttachmentThumbnail key={image.src} image={image} eager
            onPreview={(opener) => { if (!besideChat({ kind: "image", image: imageQueue.images[imageQueue.initialIndex] ?? image, images: imageQueue.images, initialIndex: imageQueue.initialIndex, message: context }, opener)) setDialogQueue(imageQueue); }}
            onFull={(opener) => { if (!besideChat({ kind: "image", image: imageQueue.images[imageQueue.initialIndex] ?? image, images: imageQueue.images, initialIndex: imageQueue.initialIndex, message: context }, opener, true)) setDialogQueue(imageQueue); }}
            className="absolute inset-0 size-full rounded-none border-0 bg-transparent" />
        ) : file ? (
          <ClipPlayer clip={file} message={context} />
        ) : (
          <Icon size={20} className="text-ink-tertiary" aria-hidden="true" />
        )}
      </div>
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
        <div className="min-w-56 flex-1">
          {made ? (
            <>
              <p dir="auto" title={card.prompt} className="truncate text-[13px] leading-[18px]">{card.prompt}</p>
              <p className="truncate text-[12px] leading-4 text-ink-tertiary tabular-nums">{mediaMeta(made)}</p>
            </>
          ) : (
            <>
              <p role="status" className="flex items-baseline gap-2 text-[13px] leading-[18px]">
                <ShimmerPhrase text={makingLabel(card)} className="min-w-0 truncate" />
                {asked && <span className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{asked}</span>}
                {clip && <span className="ms-auto shrink-0 text-[12px] leading-4 text-ink-tertiary tabular-nums" aria-hidden="true">{elapsedText(now - message.at)}</span>}
              </p>
              <p dir="auto" title={card.prompt} className="mt-0.5 line-clamp-2 text-[13px] leading-[18px] text-ink-secondary">{card.prompt}</p>
              {clip && <p className="mt-1 text-[12px] leading-4 text-ink-tertiary">{t("media.clipWait")}</p>}
            </>
          )}
        </div>
        {image && (
          <div className="flex shrink-0 items-center gap-2">
            {file && rows && (
              <button type="button" data-media-edit className="ui-button ui-button-sm" onClick={() => editInComposer(rows.botId, threadId, file, mediaFileName(card))}>
                <Pencil size={14} aria-hidden="true" />{t("media.edit")}
              </button>
            )}
            {image.downloadUrl && (
              <a href={image.downloadUrl} download={image.downloadName} className="ui-button ui-button-sm">
                <Download size={14} aria-hidden="true" />{t("attach.download")}
              </a>
            )}
          </div>
        )}
        {file && !image && <DownloadClip clip={file} message={context} />}
      </figcaption>
      {dialogQueue && image && <AttachmentPreviewDialog image={dialogQueue.images[dialogQueue.initialIndex] ?? image} images={dialogQueue.images} initialIndex={dialogQueue.initialIndex} onClose={() => setDialogQueue(null)} />}
    </figure>
  );
}

/** A media row of the transcript: its full card, the strip it starts, or nothing when an earlier row's strip holds it. */
export function MediaRow({ message, strips, threadId }: { message: TranscriptRow; strips: ReadonlyMap<string, readonly Row[] | null>; threadId: string }) {
  const strip = strips.get(message.id);
  if (strip) return <WorkingFileStrip messages={strip} threadId={threadId} />;
  return strip === null || !message.media ? null : <MediaCard message={message as Row} threadId={threadId} />;
}

const THUMB = "relative flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg";

/** The working files a bot saved for a bigger production, small and in one row, so they never crowd out the chat. */
export function WorkingFileStrip({ messages, threadId }: { messages: readonly Row[]; threadId?: string }) {
  const botWorking = use(ChatBusyContext);
  const [dialogQueue, setDialogQueue] = useState<{ images: PreviewImage[]; initialIndex: number } | null>(null);
  const besideChat = useMediaBesideChat();
  const transcriptQueue = useTranscriptImageQueue();
  const files = messages.map((message) => {
    const card = message.media;
    const made = madeImage(message);
    return { id: message.id, card, phase: mediaPhase(card, botWorking), image: made && { ...made, name: card.savedAs ?? card.prompt } };
  });
  const images = files.flatMap((file) => file.image ? [file.image] : []);
  const queueFor = (id: string, image: PreviewImage) =>
    resolvePreviewQueue(transcriptQueue, {
      messageId: id,
      kind: "media",
      matchKey: id,
      image,
      fallbackImages: images,
    });
  // Opens beside the chat (or in full view) stepping through the strip's pictures; the old dialog where neither fits.
  const open = (id: string, image: PreviewImage, opener: HTMLElement, full = false) => {
    const queue = queueFor(id, image);
    const message = threadId === undefined ? undefined : { threadId, messageId: id };
    if (!besideChat({ kind: "image", image: queue.images[queue.initialIndex] ?? image, images: queue.images, initialIndex: queue.initialIndex, message }, opener, full)) {
      setDialogQueue(queue);
    }
  };
  const made = files.filter((file) => file.phase === "done").length;
  const making = files.some((file) => file.phase === "making");
  const lost = files.length - made - files.filter((file) => file.phase === "making").length;
  const count = t(files.length === 1 ? "media.workingFiles.one" : "media.workingFiles", { count: files.length });
  return (
    <div data-look="media-strip" className="flex w-full max-w-full flex-col gap-1.5">
      <ul className="flex flex-wrap gap-1.5">
        {files.map(({ id, card, phase, image }) => {
          const Icon = phase === "failed" || phase === "stalled" ? (isClip(card) ? VideoOff : ImageOff) : isClip(card) ? Clapperboard : ImageIcon;
          const name = card.savedAs ?? card.prompt;
          const title = phase === "failed" || phase === "stalled" ? `${name}: ${endedLabel(card, phase)}`
            : card.status === "done" ? `${name} · ${mediaMeta(card)}` : name;
          return (
            <li key={id} title={title} data-media-phase={phase} className={cn(THUMB, TILE_GROUND)}>
              {image ? (
                <AttachmentThumbnail key={image.src} image={image} onPreview={(opener) => open(id, image, opener)} className="absolute inset-0 size-full rounded-none border-0 bg-transparent" />
              ) : (
                <>
                  <Icon size={16} className={cn("text-ink-tertiary", phase === "making" && "animate-status-pulse motion-reduce:animate-none")} aria-hidden="true" />
                  <span className="sr-only">{title}</span>
                </>
              )}
            </li>
          );
        })}
      </ul>
      <p role="status" className="px-1 text-[12px] leading-4 text-ink-tertiary tabular-nums">
        {[making ? t("media.workingFilesMaking", { made, count: files.length }) : count, lost > 0 && t("media.workingFilesLost", { count: lost })].filter(Boolean).join(" · ")}
      </p>
      {dialogQueue && <AttachmentPreviewDialog image={dialogQueue.images[dialogQueue.initialIndex] ?? dialogQueue.images[0]!} images={dialogQueue.images} initialIndex={dialogQueue.initialIndex} onClose={() => setDialogQueue(null)} />}
    </div>
  );
}
