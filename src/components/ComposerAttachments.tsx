import { useEffect, useRef, useState } from "react";
import { ClipboardPaste, File as FileIcon, Image as ImageIcon, LoaderCircle, MessageSquare, MessageSquareText, X } from "lucide-react";
import { cn } from "@/lib/cn";
import {
  attachmentImageUrl,
  dataTransferFiles,
  dataTransferHasFiles,
  intakeFiles,
  imageBytesLeft,
  imageSlotsLeft,
  type Attachment,
  type ChatContextOrigin,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { LazyAttachmentPreviewDialog, previewImage, type PreviewImage } from "./AttachmentPreview";
import { FileTypeIcon } from "./FileTypeIcon";
import { CitationBadge } from "./CitationUI";
import type { CitationAttachment } from "@/lib/citations";
import { t } from "@/lib/i18n";
import { attachNoticeText, pasteSummaryText, sizeText } from "@/lib/attach-notice";
import { localizedTaskTitle } from "@/lib/task-title";
import type { PlaceKey } from "../../shared/place-ids";

/** Electron 32 removed File.path — only the preload can name a file. */
export function pathForFile(file: File): string {
  return window.ogb?.getPathForFile?.(file) ?? "";
}

export type ComposerPreviewImage = PreviewImage & { id: string };

/** Pending composer images as a preview queue, in chip order, keyed by attachment id. */
export function composerImagePreviews(items: readonly Attachment[]): ComposerPreviewImage[] {
  return items.flatMap((attachment) => {
    if (attachment.kind !== "image") return [];
    const image = previewImage(attachment.path, attachment.name);
    if (image) return [{ ...image, id: attachment.id }];
    if (attachment.previewUrl) return [{ src: attachment.previewUrl, name: attachment.name, id: attachment.id }];
    return [];
  });
}

/** Index of `id` in the preview queue, or -1 when that chip is not in it. */
export function composerPreviewIndex(images: readonly ComposerPreviewImage[], id: string): number {
  return images.findIndex((image) => image.id === id);
}

const THREAD_PANEL = "[data-thread-panel]";

// The open thread panel under a point, or null for the main view. The drop overlay covers the
// whole window, so the event target can't tell where the files were dropped; the point can.
function threadPanelAt(x: number, y: number): Element | null {
  for (const panel of document.querySelectorAll(THREAD_PANEL)) {
    const r = panel.getBoundingClientRect();
    if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return panel;
  }
  return null;
}

/** A file's place for a bot on this same computer: the desktop app on its own server, never one paired to another. */
export function localPathForFile(file: File): string {
  return window.ogb?.remoteClient?.active === true ? "" : pathForFile(file);
}

export function ComposerAttachments({
  items,
  onAdd,
  onRemove,
  onChangeCitation,
  onDisplayInChatBox,
  allowImages = true,
  notice,
  onNotice,
  onPendingChange,
  uploadImage,
  place,
}: {
  items: Attachment[];
  onAdd: (attachments: Attachment[]) => void;
  onRemove: (id: string) => void;
  onChangeCitation: (citation: CitationAttachment) => void;
  onDisplayInChatBox: (attachment: PasteAttachment) => void;
  allowImages?: boolean;
  notice: string | null;
  onNotice: (notice: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
  uploadImage: (file: File) => Promise<Attachment | null>;
  /** A bot of another place opened in place: a file dropped here is kept there, where that bot reads it. */
  place?: PlaceKey;
}) {
  const [dragging, setDragging] = useState(false);
  // Live queue by id so a failed upload drops its revoked blob instead of leaving it arrowable.
  const [previewId, setPreviewId] = useState<string | null>(null);
  const previewQueue = previewId ? composerImagePreviews(items) : [];
  const previewIndex = previewId ? composerPreviewIndex(previewQueue, previewId) : -1;
  const preview = previewIndex >= 0 ? previewQueue[previewIndex]! : null;
  const openPreview = (id: string) => {
    if (composerPreviewIndex(composerImagePreviews(items), id) < 0) return;
    setPreviewId(id);
  };
  useEffect(() => {
    if (previewId !== null && previewIndex < 0) setPreviewId(null);
  }, [previewId, previewIndex]);
  // dragenter/dragleave fire once per element crossed, so the overlay tracks depth.
  const depth = useRef(0);
  // A drop past the images the message can still take is left out with a notice.
  const imageSlots = imageSlotsLeft(items);
  const imageBytes = imageBytesLeft(items);
  const callbacks = useRef({ onAdd, onNotice, onPendingChange, allowImages, imageSlots, imageBytes, uploadImage, place });
  callbacks.current = { onAdd, onNotice, onPendingChange, allowImages, imageSlots, imageBytes, uploadImage, place };
  const pendingDrops = useRef(new Set<symbol>());
  // Marks which pane this composer sits in, so a drop is taken only by the composer under it.
  const anchor = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const carriesFiles = (e: DragEvent) => dataTransferHasFiles(e.dataTransfer);

    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current += 1;
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    };
    // Without preventDefault the window navigates to the dropped file.
    const onOver = (e: DragEvent) => {
      if (carriesFiles(e)) e.preventDefault();
    };
    const onDrop = async (e: DragEvent) => {
      const hasFiles = carriesFiles(e);
      const wasDragging = depth.current > 0;
      depth.current = 0;
      setDragging(false);
      if (!hasFiles && !wasDragging) return;
      e.preventDefault();
      if (threadPanelAt(e.clientX, e.clientY) !== (anchor.current?.closest(THREAD_PANEL) ?? null)) return;
      const files = dataTransferFiles(e.dataTransfer);
      if (files.length === 0) {
        callbacks.current.onNotice(t("attach.dropUnavailable"));
        return;
      }
      const operation = Symbol("attachment-drop");
      pendingDrops.current.add(operation);
      callbacks.current.onPendingChange?.(true);
      try {
        const { attachments, problems } = await intakeFiles(files, {
          allowImages: callbacks.current.allowImages,
          getPath: pathForFile,
          localPath: localPathForFile,
          uploadImage: callbacks.current.uploadImage,
          place: callbacks.current.place,
          imageSlots: callbacks.current.imageSlots,
          imageBytes: callbacks.current.imageBytes,
        });
        if (attachments.length) callbacks.current.onAdd(attachments);
        const message = attachNoticeText(problems);
        if (message) callbacks.current.onNotice(message);
      } finally {
        if (pendingDrops.current.delete(operation)) callbacks.current.onPendingChange?.(false);
      }
    };

    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return (
    <>
      <span ref={anchor} hidden />
      {dragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-10">
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/90 px-8 py-6 text-[14px] font-medium text-ink shadow-2xl">
            {t("composer.dropToAttach")}
          </div>
        </div>
      )}

      {notice && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            onClick={() => onNotice(null)}
            aria-label={t("composer.notice.dismiss")}
            className="shrink-0 rounded p-0.5"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {items.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {items.map((a) =>
            a.kind === "citation" ? (
              <CitationBadge
                key={a.id}
                citation={a}
                onChange={onChangeCitation}
                onRemove={() => onRemove(a.id)}
                solid
              />
            ) : a.kind === "paste" && a.chat ? (
              <ChatChip key={a.id} chat={a.chat} onRemove={() => onRemove(a.id)} />
            ) : a.kind === "paste" ? (
              <Chip
                key={a.id}
                label="PASTED"
                title={a.text.slice(0, 4000)}
                onRemove={() => onRemove(a.id)}
              >
                <div className="relative h-[76px] overflow-hidden">
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.45] text-ink-secondary">
                    {a.text.slice(0, 400)}
                  </pre>
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-b from-transparent to-raised" />
                </div>
                <div className="mt-1 text-[11px] text-ink-tertiary">{pasteSummaryText(a)}</div>
                <button
                  type="button"
                  onClick={() => onDisplayInChatBox(a)}
                  className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent/25 bg-accent/5 px-2 py-1.5 text-[11px] font-medium text-accent-text transition-colors hover:border-accent/50 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
                  aria-label={t("composer.chip.displayLabel")}
                  title={t("composer.chip.display")}
                >
                  <MessageSquareText size={12} aria-hidden="true" />
                  <span>{t("composer.chip.display")}</span>
                </button>
              </Chip>
            ) : a.kind === "image" ? (
              <Chip key={a.id} label="IMAGE" title={a.name} onRemove={() => onRemove(a.id)}>
                <button
                  type="button"
                  onClick={() => openPreview(a.id)}
                  disabled={!attachmentImageUrl(a.path) && !a.previewUrl}
                  aria-busy={a.uploading || undefined}
                  className="relative flex h-[76px] w-full items-center justify-center overflow-hidden rounded-lg bg-inset team-look:h-14 team-look:rounded-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-default"
                  aria-label={t("attach.previewAria", { name: a.name })}
                >
                  <img
                    src={attachmentImageUrl(a.path) ?? a.previewUrl}
                    alt={a.name}
                    loading="eager"
                    fetchPriority="high"
                    className="max-h-[76px] max-w-full object-contain team-look:size-full team-look:object-cover"
                  />
                  {a.uploading && (
                    <span className="absolute bottom-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-black/65 text-white shadow-sm">
                      <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                    </span>
                  )}
                </button>
                <div className="mt-1 truncate text-[11px] text-ink-tertiary team-look:hidden">
                  {a.uploading ? t("composer.chip.uploading") : a.size ? sizeText(a.size) : a.name}
                </div>
              </Chip>
            ) : (
              <Chip key={a.id} label="FILE" title={a.path} onRemove={() => onRemove(a.id)}>
                <div className="flex h-[76px] items-center gap-2 team-look:h-auto team-look:min-h-10">
                  <FileTypeIcon name={a.name} size={16} className="text-ink-secondary" />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] text-ink team-look:text-[13px]">{a.name}</div>
                    <div className="text-[11px] text-ink-tertiary">{sizeText(a.size)}</div>
                  </div>
                </div>
              </Chip>
            ),
          )}
        </div>
      )}
      {preview && (
        <LazyAttachmentPreviewDialog
          key={`${previewId}:${previewQueue.map((image) => image.id).join(",")}`}
          image={preview}
          images={previewQueue.length > 1 ? previewQueue : undefined}
          initialIndex={previewIndex}
          onClose={() => setPreviewId(null)}
        />
      )}
    </>
  );
}

function ChatChip({ chat, onRemove }: { chat: ChatContextOrigin; onRemove: () => void }) {
  const title = chat.title ? localizedTaskTitle(chat.title) : t("task.untitledChat");
  return (
    <Chip label="CHAT" title={title} onRemove={onRemove}>
      <div data-chat-context={chat.threadId} className="flex h-[76px] min-w-0 flex-col justify-center team-look:h-auto team-look:min-h-10">
        <div className="truncate text-[12px] font-medium text-ink">{title}</div>
        <div className="truncate text-[11px] text-ink-secondary">{chat.ownerName}</div>
        <div className="mt-1 text-[11px] text-ink-tertiary">{t(chat.messages === 1 ? "composer.chip.chatSummary.one" : "composer.chip.chatSummary.other", { count: chat.messages })}</div>
      </div>
    </Chip>
  );
}

const CHIP_LABEL = { PASTED: "composer.chip.pasted", CHAT: "composer.chip.chat", IMAGE: "composer.chip.image", FILE: "composer.chip.file" } as const;
const REMOVE_LABEL = { PASTED: "composer.chip.removePasted", CHAT: "composer.chip.removeChat", IMAGE: "composer.chip.removeFile", FILE: "composer.chip.removeFile" } as const;

function Chip({
  children,
  label,
  title,
  onRemove,
}: {
  children: React.ReactNode;
  label: keyof typeof CHIP_LABEL;
  title: string;
  onRemove: () => void;
}) {
  const Icon = label === "PASTED" ? ClipboardPaste : label === "CHAT" ? MessageSquare : label === "IMAGE" ? ImageIcon : FileIcon;
  return (
    <div
      title={title}
      data-attachment={label}
      className={cn(
        "group relative w-[172px] rounded-xl border border-hairline/40 bg-raised px-2.5 py-2 team-look:rounded-[14px]",
        "transition-colors hover:border-hairline",
        label === "IMAGE" ? "team-look:w-[58px] team-look:p-0" : label !== "PASTED" && "team-look:w-auto team-look:max-w-60 team-look:px-3 team-look:py-2",
      )}
    >
      {children}
      <div data-attachment-kind="" className="mt-1 flex items-center gap-1 team-look:hidden">
        <Icon size={11} className="text-ink-tertiary" />
        <span className="rounded border border-hairline/60 px-1 py-px text-[10px] font-medium tracking-wide text-ink-secondary">
          {t(CHIP_LABEL[label])}
        </span>
      </div>
      {/* Not `hidden`: that would take the only way to remove a chip out of the keyboard's reach. */}
      <button
        onClick={onRemove}
        aria-label={t(REMOVE_LABEL[label], { title })}
        className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-hairline/60 bg-panel text-ink-secondary opacity-0 transition-opacity hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 touch:opacity-100"
      >
        <X size={11} />
      </button>
    </div>
  );
}
