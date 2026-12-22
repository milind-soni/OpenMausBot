import { useRef, useState } from "react";
import { Crosshair, Film, Highlighter, MessageSquare, MousePointer2, PenLine, Spline, SquareDashed, StickyNote, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { removePointedChip, setFileCommentStatus, setPointedNote, useFileComments, usePointedChips } from "@/lib/pointed-chips";
import { removeBrowserPick, removeRecordingStep, setBrowserPickNote, useBrowserPicks, type ComposerPick } from "@/lib/browser-picks";
import { useRecordingVideo } from "@/lib/recording-video";
import { fileCommentPlaceLabel } from "../FileComments";
import { pointedLabel } from "../../../shared/app-frame/point";
import { browserPickSite } from "../../../shared/browser-pick";
import { screenPickWords } from "../../../shared/screen-pick";
import { saidQuote } from "../point/PointChips";
import { recordingLabel, RecordingReview } from "../point/RecordingReview";
import { demonstrationPictures, type DemonstrationPick } from "../../../shared/demonstration";

const CHIP = "inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_40%)] bg-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_10%)] ps-2.5 pe-1 text-[13px] text-ink";
const REMOVE = "flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink";

/** A browser or screen pick's words on its chip: the element's own text, or what kind of mark it is. */
export function browserPickLabel(pick: ComposerPick): string {
  if (pick.kind === "demonstration") return recordingLabel(pick);
  if (pick.kind === "screen") return pick.what === "area" ? t("point.chip.area") : screenPickWords(pick.element) || t(pick.what === "trail" ? "point.chip.trail" : "point.chip.spot");
  if (pick.what === "area") return t("browser.point.area");
  if (pick.what === "drawing") return t("browser.point.drawing");
  return pointedLabel({ text: pick.element?.text ?? "" }) ?? t("chat.preview.pointedPart");
}

/** The parts of a page, or of the bot's browser, the person pointed at, and their comments on files, waiting to go with
 * their next message in that order. Each is numbered as its outline in the page is, and a click on a pick opens a note
 * that goes to the bot with that part. */
export function PointedChips({ threadId, onPictureRemoved }: {
  threadId: string;
  /** A removed browser pick's picture, to take off the message with it. */
  onPictureRemoved?: (name: string) => void;
}) {
  const chips = usePointedChips(threadId);
  const browserPicks = useBrowserPicks(threadId);
  const [editing, setEditing] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const comments = useFileComments(threadId).filter((comment) => comment.status === "queued");
  if (!chips.length && !browserPicks.length && !comments.length) return null;
  const openChip = chips.find((chip) => chip.id === editing);
  const openPick = browserPicks.find((pick) => pick.id === editing);
  const openRecording = openPick?.kind === "demonstration" ? openPick : null;
  const open = openChip ?? openPick;
  const openLabel = openChip ? pointedLabel(openChip) ?? t("chat.preview.pointedPart") : openPick ? browserPickLabel(openPick) : "";
  const noteButton = (id: string, label: string, number: number, detail: string, note: string | undefined) => (
    <button type="button" data-pointed-note-for={id} onClick={() => setEditing(editing === id ? null : id)} aria-expanded={editing === id}
      aria-label={t("chat.preview.notePoint", { label })} className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-[12px] font-semibold text-accent-text">{number}</span>
      <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
      <bdi dir="auto" className="max-w-24 shrink-0 truncate text-[12px] text-ink-tertiary">{detail}</bdi>
      {note ? <StickyNote size={12} aria-hidden="true" className="shrink-0 text-accent-text" /> : null}
    </button>
  );
  return (
    <div data-pointed-chips className="mb-2">
      <div ref={list} className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
        {chips.map((chip, index) => {
          const label = pointedLabel(chip) ?? t("chat.preview.pointedPart");
          const Icon = chip.range ? Highlighter : Crosshair;
          return (
            <span key={chip.id} data-pointed-chip={chip.selector} title={`${chip.title} · <${chip.tag}> ${chip.selector}${chip.note ? `\n${chip.note}` : ""}`} className={CHIP}>
              <Icon size={14} aria-hidden="true" className="shrink-0 text-accent-text" />
              {noteButton(chip.id, label, index + 1, `<${chip.tag}>`, chip.note)}
              <button type="button" onClick={() => removePointedChip(threadId, chip.id)} aria-label={t("chat.preview.removePoint", { label })} className={REMOVE}>
                <X size={12} />
              </button>
            </span>
          );
        })}
        {browserPicks.map((pick, index) => {
          const label = browserPickLabel(pick);
          if (pick.kind === "demonstration") {
            const remove = () => {
              removeBrowserPick(threadId, pick.id);
              for (const name of demonstrationPictures(pick)) onPictureRemoved?.(name);
            };
            return (
              <span key={pick.id} data-browser-pick-chip="recording" data-pick-id={pick.id} title={pick.narration ?? label} className={CHIP}>
                <Film size={14} aria-hidden="true" className="shrink-0 text-accent-text" />
                <button type="button" data-recording-open={pick.id} onClick={() => setEditing(editing === pick.id ? null : pick.id)} aria-expanded={editing === pick.id} className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-[12px] font-semibold text-accent-text">{chips.length + index + 1}</span>
                  <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
                  <span className="shrink-0 text-[12px] text-ink-tertiary">{t("point.recording.steps", { count: pick.steps.length })}</span>
                </button>
                <button type="button" onClick={remove} aria-label={t("chat.preview.removePoint", { label })} className={REMOVE}>
                  <X size={12} />
                </button>
              </span>
            );
          }
          const Icon = pick.kind === "screen" ? (pick.what === "trail" ? Spline : pick.what === "area" ? SquareDashed : MousePointer2) : pick.what === "element" ? Crosshair : pick.what === "area" ? SquareDashed : PenLine;
          const detail = pick.kind === "screen" ? (pick.said ? saidQuote({ pick }) : pick.app?.name ?? "") : pick.what === "element" ? `<${pick.element?.tag ?? ""}>` : browserPickSite(pick.pageUrl);
          const where = pick.kind === "screen" ? [pick.app?.name, pick.windowTitle].filter(Boolean).join(" · ") : `${pick.title || pick.pageUrl}${pick.element ? ` · <${pick.element.tag}> ${pick.element.selector}` : ""}`;
          const remove = () => {
            const removed = removeBrowserPick(threadId, pick.id);
            if (removed?.picture) onPictureRemoved?.(removed.picture);
          };
          return (
            <span key={pick.id} data-browser-pick-chip={pick.what} data-pick-id={pick.id} title={`${where}${pick.note ? `\n${pick.note}` : ""}`} className={CHIP}>
              <Icon size={14} aria-hidden="true" className="shrink-0 text-accent-text" />
              {noteButton(pick.id, label, chips.length + index + 1, detail, pick.note)}
              <button type="button" onClick={remove} aria-label={t("chat.preview.removePoint", { label })} className={REMOVE}>
                <X size={12} />
              </button>
            </span>
          );
        })}
        {comments.map((comment, index) => {
          const name = comment.path.split(/[\\/]/).pop() || comment.path;
          const label = pointedLabel({ text: comment.quote }) ?? fileCommentPlaceLabel(comment.anchor);
          return (
            <span key={comment.id} data-file-comment-chip={comment.id} title={`${comment.path} · ${fileCommentPlaceLabel(comment.anchor)}${comment.note ? `
${comment.note}` : ""}`} className={CHIP}>
              <MessageSquare size={14} aria-hidden="true" className="shrink-0 text-accent-text" />
              <span className="shrink-0 text-[12px] font-semibold text-accent-text">{chips.length + browserPicks.length + index + 1}</span>
              <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
              <bdi dir="auto" className="max-w-24 shrink-0 truncate text-[12px] text-ink-tertiary">{name}</bdi>
              {comment.note ? <StickyNote size={12} aria-hidden="true" className="shrink-0 text-accent-text" /> : null}
              <button type="button" onClick={() => setFileCommentStatus(threadId, comment.id, "open")} aria-label={t("fileComments.chipRemove", { label })} className={REMOVE}>
                <X size={12} />
              </button>
            </span>
          );
        })}
      </div>
      {openRecording ? <ComposerRecording threadId={threadId} pick={openRecording} onPictureRemoved={onPictureRemoved} /> : open ? (
        <input data-pointed-note autoFocus value={open.note ?? ""}
          onChange={(event) => (openChip ? setPointedNote : setBrowserPickNote)(threadId, open.id, event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setEditing(null);
            list.current?.querySelector<HTMLButtonElement>(`[data-pointed-note-for="${CSS.escape(open.id)}"]`)?.focus();
          }}
          placeholder={t("chat.preview.pointNote", { label: openLabel })} aria-label={t("chat.preview.pointNote", { label: openLabel })}
          className="mt-1.5 h-8 w-full rounded-lg border border-ink/[0.12] bg-composer px-2.5 text-[13px] text-ink outline-none focus:border-accent/60" />
      ) : null}
    </div>
  );
}

function ComposerRecording({ threadId, pick, onPictureRemoved }: { threadId: string; pick: DemonstrationPick & { id: string }; onPictureRemoved?: (name: string) => void }) {
  const video = useRecordingVideo(pick.id);
  return (
    <RecordingReview pick={pick} video={video} onRemoveStep={(index) => {
      const picture = removeRecordingStep(threadId, pick.id, index);
      if (picture) onPictureRemoved?.(picture);
    }} />
  );
}
