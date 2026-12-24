import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, MessageSquarePlus, Send, Undo2, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { storeDraftPart, storedDraftPart } from "@/lib/drafts";
import { imeComposing } from "@/lib/send-key";
import { cellBlock, inCellBlock } from "@/lib/sheet-cells";
import { addFileComment, queueFileComments, reattachFileComments, removeFileComment, setFileCommentStatus, useFileComments } from "@/lib/pointed-chips";
import { useOptionalStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import type { MessageAttachmentContext } from "./AttachmentPreview";
import { anchorIn, FILE_COMMENT_LIMITS, isStoredFileComment, quoteSpans, type FileComment, type FileCommentAnchor } from "../../shared/file-comment";

const HIGHLIGHT = "omb-file-comment";
const BUTTON_HEIGHT = 32;
const KINDS: ReadonlyArray<FileCommentAnchor["kind"]> = ["lines", "page", "cells", "passage"];

type Draft = Omit<FileComment, "note">;
type Placed = Pick<FileComment, "anchor" | "before" | "after">;

/** What a person comments on: the element a viewer marks `data-commentable` with its kind of anchor, or, for a viewer
 * drawn in a same-origin frame, that frame's body. */
interface Surface {
  root: HTMLElement;
  kind: FileCommentAnchor["kind"];
  frame: HTMLIFrameElement | null;
  sheet?: string;
}

function surfaceIn(holder: HTMLElement | null): Surface | null {
  const marked = holder?.querySelector<HTMLElement>("[data-commentable]");
  const kind = KINDS.find((each) => each === marked?.dataset.commentable);
  if (!marked || !kind) return null;
  if (marked.tagName !== "IFRAME") return { root: marked, kind, frame: null, ...(marked.dataset.sheet ? { sheet: marked.dataset.sheet } : {}) };
  const body = (marked as HTMLIFrameElement).contentDocument?.body;
  return body ? { root: body, kind, frame: marked as HTMLIFrameElement } : null;
}

const DRAFTS_KEY = "omb-file-comment-drafts";
function keptDraft(key: string): { draft: Draft; note: string } | undefined {
  const kept = storedDraftPart(DRAFTS_KEY, key) as { draft?: unknown; note?: unknown } | null | undefined;
  return kept && isStoredFileComment(kept.draft) && typeof kept.note === "string" ? { draft: kept.draft, note: kept.note } : undefined;
}
const draftKey = (threadId: string, path: string) => `${threadId}\u0000${path}`;

export function fileCommentPlaceLabel(anchor: FileCommentAnchor): string {
  if (anchor.kind === "page") return t("fileComments.page", { page: anchor.page });
  if (anchor.kind === "cells") return t("fileComments.cells", { sheet: anchor.sheet, cells: anchor.cells });
  if (anchor.kind === "passage") return t("fileComments.passage");
  return anchor.startLine === anchor.endLine ? t("fileComments.line", { line: anchor.startLine }) : t("fileComments.lines", { start: anchor.startLine, end: anchor.endLine });
}

function selectionIn(surface: Surface | null): Range | null {
  const selection = surface?.root.ownerDocument.getSelection();
  if (!surface || !selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return surface.root.contains(range.commonAncestorContainer) && range.toString().trim() ? range : null;
}

function textAround(view: HTMLElement, range: Range): { before: string; after: string; offset: number; total: number } {
  const head = view.ownerDocument.createRange();
  head.setStart(view, 0);
  head.setEnd(range.startContainer, range.startOffset);
  const tail = view.ownerDocument.createRange();
  tail.setStart(range.endContainer, range.endOffset);
  tail.setEnd(view, view.childNodes.length);
  const ahead = head.toString();
  return { before: ahead.slice(-FILE_COMMENT_LIMITS.context), after: tail.toString().slice(0, FILE_COMMENT_LIMITS.context), offset: ahead.length, total: ahead.length + range.toString().length + tail.toString().length };
}

const elementOf = (node: Node): Element | null => (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement);

/** The cells whose text the selection takes some of: a selection that ends at the very start of the next cell leaves
 * that cell out. */
function selectedCells(range: Range, root: HTMLElement): string[] {
  const names: string[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    const name = node.data.slice(start, end).trim() && node.parentElement?.closest<HTMLElement>("[data-cell]")?.dataset.cell;
    if (name) names.push(name);
  }
  return names;
}

/** Where a selection sits in the file, by the surface's kind; null when it cannot be placed. */
function placeSelection(surface: Surface, range: Range, quote: string, source: string | undefined): Placed | null {
  const around = textAround(surface.root, range);
  if (surface.kind === "lines") {
    if (source === undefined) return null;
    const near = surface.root.tagName === "PRE" ? around.offset : Math.round((around.offset / Math.max(1, around.total)) * source.length);
    const found = anchorIn(source, quote, around.before, around.after, near);
    if (!found) return null;
    const { ambiguous: _ambiguous, ...placed } = found;
    return placed;
  }
  if (surface.kind === "page") {
    const page = elementOf(range.startContainer)?.closest<HTMLElement>("[data-pdf-page]");
    const number = Number(page?.dataset.pdfPage);
    if (!page || !Number.isInteger(number) || number < 1) return null;
    const onPage = textAround(page, range);
    return { anchor: { kind: "page", page: number }, before: onPage.before, after: onPage.after };
  }
  if (surface.kind === "cells") {
    const cells = selectedCells(range, surface.root);
    return cells.length && surface.sheet ? { anchor: { kind: "cells", sheet: surface.sheet, cells: cellBlock(cells) }, before: around.before, after: around.after } : null;
  }
  return { anchor: { kind: "passage" }, before: around.before, after: around.after };
}

/** The part of the surface a comment's quote is looked for in; null when it is not on screen. */
function scopeOf(surface: Surface, anchor: FileCommentAnchor): Element | null {
  if (anchor.kind === "page") return surface.kind === "page" ? surface.root.querySelector(`[data-pdf-page="${anchor.page}"]`) : null;
  if (anchor.kind === "cells") return surface.kind === "cells" && anchor.sheet === surface.sheet ? surface.root : null;
  return anchor.kind === surface.kind ? surface.root : null;
}

/** Marks each comment's quote where it is drawn, nearest to where its source offset falls when it shows more than once. */
function paintHighlights(surface: Surface, list: ReadonlyArray<Pick<FileComment, "quote" | "anchor">>, sourceLength: number) {
  const view = surface.root.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  if (!view || !("highlights" in view.CSS) || typeof view.Highlight === "undefined") return;
  const ranges: Range[] = [];
  for (const comment of list) {
    const scope = scopeOf(surface, comment.anchor);
    if (!scope || !comment.quote.trim()) continue;
    const anchor = comment.anchor;
    const inAnchor = anchor.kind === "cells" ? (node: Text) => inCellBlock(node.parentElement?.closest<HTMLElement>("[data-cell]")?.dataset.cell, anchor.cells) : () => true;
    const nodes: Text[] = [];
    const starts: number[] = [];
    let text = "";
    const walker = surface.root.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!inAnchor(node as Text)) continue;
      nodes.push(node as Text);
      starts.push(text.length);
      text += (node as Text).data;
    }
    const at = (offset: number): [Text, number] | null => {
      let low = 0;
      let high = nodes.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid]! <= offset) low = mid;
        else high = mid - 1;
      }
      const node = nodes[low];
      return node ? [node, Math.min(offset - starts[low]!, node.data.length)] : null;
    };
    const want = comment.anchor.kind === "lines" && sourceLength ? comment.anchor.start / sourceLength : 0;
    let best: { start: number; end: number; distance: number } | null = null;
    for (const span of quoteSpans(text, comment.quote, false)) {
      const distance = Math.abs(span.start / Math.max(1, text.length) - want);
      if (!best || distance < best.distance) best = { ...span, distance };
    }
    const start = best && at(best.start);
    const end = best && at(best.end);
    if (!start || !end) continue;
    const range = surface.root.ownerDocument.createRange();
    range.setStart(...start);
    range.setEnd(...end);
    ranges.push(range);
  }
  view.CSS.highlights.set(HIGHLIGHT, new view.Highlight(...ranges));
}

interface CommentableProps {
  message: MessageAttachmentContext;
  /** The saved copy on screen, and the path the pane names it by. */
  copy: string;
  shownPath: string;
  /** A text file's own text, which a comment's lines are counted in. */
  text?: string;
  children: ReactNode;
}

/** A file drawn in the side pane, with the comment layer over it unless the conversation is a room, whose sends carry
 * no comments. A preview drawn outside any store shows the file alone. */
export function CommentableFile({ enabled, ...layer }: CommentableProps & { enabled: boolean }) {
  const inStore = useOptionalStoreRef() !== null;
  return inStore && enabled ? <CommentsOutsideRooms {...layer} /> : layer.children;
}

/** A comment names the file the bot wrote, which it can open, rather than the copy saved with the message. */
function CommentsOutsideRooms({ message, copy, shownPath, text, children }: CommentableProps) {
  const room = useStoreSelector((state) => state.groups.some((group) => group.threadId === message.threadId || group.tasks?.some((task) => task.threadId === message.threadId)));
  const written = useStoreSelector((state) => {
    const attachment = state.bots.find((bot) => bot.threadId === message.threadId)?.messages
      .find((each) => each.id === message.messageId)?.attachments?.find((each) => each.path === copy);
    return attachment?.kind === "file" ? attachment.source : undefined;
  });
  return room ? children : <FileCommentLayer threadId={message.threadId} path={written ?? shownPath} source={text}>{children}</FileCommentLayer>;
}

/** Comments on a file drawn in the side pane: select text and press Comment (or Ctrl+Shift+C), write what the bot
 * should do, and the comment waits in the message box for the next message. */
export function FileCommentLayer({ threadId, path, source, children }: { threadId: string; path: string; source?: string; children: ReactNode }) {
  const all = useFileComments(threadId);
  const comments = all.filter((comment) => comment.path === path);
  const live = comments.filter((comment) => comment.status !== "resolved");
  const frame = useRef<HTMLDivElement>(null);
  const noteField = useRef<HTMLTextAreaElement>(null);
  const [button, setButton] = useState<{ top: number; left: number } | null>(null);
  const [kept] = useState(() => keptDraft(draftKey(threadId, path)));
  const [draft, setDraft] = useState<Draft | null>(kept?.draft ?? null);
  const [note, setNote] = useState(kept?.note ?? "");
  const [problem, setProblem] = useState("");
  const [surfaceRoot, setSurfaceRoot] = useState<HTMLElement | null>(null);
  const surface = () => surfaceIn(frame.current);

  useEffect(() => { if (source !== undefined) reattachFileComments(threadId, path, source); }, [threadId, path, source]);

  useEffect(() => {
    const key = draftKey(threadId, path);
    storeDraftPart(DRAFTS_KEY, key, draft ? { draft, note } : undefined);
  }, [threadId, path, draft, note]);

  const paint = () => {
    const current = surface();
    if (current) paintHighlights(current, draft ? [...live, draft] : live, source?.length ?? 0);
  };
  const paintRef = useRef(paint);
  paintRef.current = paint;

  // A viewer draws its text after it opens, and some draw it again (code colouring, a PDF's pages as they scroll, a
  // spreadsheet's other sheet, a Word file's frame once it loads), replacing the nodes a highlight sits on.
  useEffect(() => {
    const holder = frame.current;
    if (!holder) return;
    const look = () => {
      setSurfaceRoot(surfaceIn(holder)?.root ?? null);
      paintRef.current();
    };
    look();
    const observer = new MutationObserver(look);
    observer.observe(holder, { childList: true, subtree: true });
    holder.addEventListener("load", look, true);
    return () => {
      observer.disconnect();
      holder.removeEventListener("load", look, true);
    };
  }, []);

  useEffect(() => {
    paint();
    const view = surfaceRoot?.ownerDocument.defaultView as (Window & typeof globalThis) | null | undefined;
    return () => { if (view && "highlights" in view.CSS) view.CSS.highlights.delete(HIGHLIGHT); };
  });

  const start = () => {
    const current = surface();
    const range = selectionIn(current);
    if (!current || !range || draft) return;
    setButton(null);
    const quote = range.toString().replace(/\s+/g, " ").trim();
    if (Array.from(quote).length > FILE_COMMENT_LIMITS.quote) {
      setProblem(t("fileComments.tooLong"));
      return;
    }
    const placed = placeSelection(current, range, quote, source);
    if (!placed) {
      setProblem(t(current.kind === "cells" ? "fileComments.cellsOnly" : "fileComments.notFound"));
      return;
    }
    setProblem("");
    setDraft({ kind: "file", threadId, path, quote, ...placed });
    setNote("");
    requestAnimationFrame(() => noteField.current?.focus({ preventScroll: true }));
  };

  const place = () => {
    const current = surface();
    const range = selectionIn(current);
    const box = frame.current?.getBoundingClientRect();
    if (!current || !range || !box || draft) {
      setButton(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const inFrame = current.frame?.getBoundingClientRect();
    const top = rect.top + (inFrame && current.frame ? inFrame.top + current.frame.clientTop : 0);
    const bottom = rect.bottom + (inFrame && current.frame ? inFrame.top + current.frame.clientTop : 0);
    const left = rect.left + (inFrame && current.frame ? inFrame.left + current.frame.clientLeft : 0);
    const above = top - box.top - BUTTON_HEIGHT - 6;
    setButton({ top: above >= 0 ? above : bottom - box.top + 6, left: Math.min(Math.max(0, left - box.left), Math.max(0, box.width - 120)) });
  };

  const handlers = useRef({ start, place });
  handlers.current = { start, place };

  useEffect(() => {
    const doc = surfaceRoot?.ownerDocument ?? document;
    const inFrame = doc !== document;
    const onMouseUp = () => requestAnimationFrame(() => handlers.current.place());
    const onKeyUp = (event: KeyboardEvent) => { if (event.shiftKey || event.key.startsWith("Arrow")) handlers.current.place(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== "c") return;
      if (!selectionIn(surfaceIn(frame.current))) return;
      event.preventDefault();
      handlers.current.start();
    };
    const onScroll = (event: Event) => { if (inFrame || frame.current?.contains(event.target as Node)) setButton(null); };
    const onSelection = () => { if (!selectionIn(surfaceIn(frame.current))) setButton(null); };
    doc.addEventListener("mouseup", onMouseUp);
    doc.addEventListener("keyup", onKeyUp);
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("scroll", onScroll, true);
    doc.addEventListener("selectionchange", onSelection);
    return () => {
      doc.removeEventListener("mouseup", onMouseUp);
      doc.removeEventListener("keyup", onKeyUp);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("selectionchange", onSelection);
    };
  }, [surfaceRoot]);

  const save = () => {
    if (!draft) return;
    const now = draft.anchor.kind === "lines" && source !== undefined ? anchorIn(source, draft.quote, draft.before, draft.after, draft.anchor.start) : null;
    if (draft.anchor.kind === "lines" && source !== undefined && !now) {
      setProblem(t("fileComments.notFound"));
      return;
    }
    const { ambiguous: _ambiguous, ...placed } = now ?? {};
    if (!addFileComment(threadId, { ...draft, ...placed, note: note.trim() })) {
      setProblem(t("fileComments.full"));
      return;
    }
    setDraft(null);
    setNote("");
    setButton(null);
    surfaceRoot?.ownerDocument.getSelection()?.removeAllRanges();
  };
  const cancel = () => {
    setDraft(null);
    setNote("");
    setButton(null);
  };
  const open = live.filter((comment) => comment.status === "open").length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div ref={frame} className="relative flex min-h-0 flex-1 flex-col">
        {children}
        {button && !draft && (
          <button type="button" data-file-comment-start style={{ top: button.top, insetInlineStart: button.left }} title={t("fileComments.commentHint")}
            onMouseDown={(event) => event.preventDefault()} onClick={start}
            className="absolute z-10 inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline bg-panel px-2.5 text-[13px] text-ink shadow-md hover:bg-raised">
            <MessageSquarePlus size={14} aria-hidden="true" className="text-accent-text" />{t("fileComments.comment")}
          </button>
        )}
      </div>
      {problem && <p role="alert" className="text-[12px] text-danger">{problem}</p>}
      {draft && (
        <div data-file-comment-draft className="rounded-lg border border-accent/50 bg-panel p-2.5">
          <p className="text-[12px] text-ink-tertiary">{fileCommentPlaceLabel(draft.anchor)}</p>
          <blockquote dir="auto" className="mt-1 line-clamp-2 border-s-2 border-accent/60 ps-2 text-[13px] text-ink-secondary">{draft.quote}</blockquote>
          <textarea ref={noteField} value={note} rows={2} maxLength={FILE_COMMENT_LIMITS.note} aria-label={t("fileComments.notePlaceholder")} placeholder={t("fileComments.notePlaceholder")}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (imeComposing(event.nativeEvent)) {
                event.stopPropagation();
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancel();
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                save();
              }
            }}
            className="mt-2 w-full resize-none rounded-lg border border-ink/[0.12] bg-composer px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-accent/60" />
          <div className="mt-1.5 flex justify-end gap-1.5">
            <button type="button" className="ui-button ui-button-sm ui-button-pill" onClick={cancel}>{t("common.cancel")}</button>
            <button type="button" data-file-comment-save className="ui-button ui-button-sm ui-button-pill ui-button-primary" onClick={save}>{t("fileComments.save")}</button>
          </div>
        </div>
      )}
      {comments.length > 0 && (
        <section data-file-comments aria-label={t("fileComments.title")} className="flex max-h-[40%] min-h-0 shrink-0 flex-col rounded-lg border border-hairline/40">
          <header className="flex items-center gap-2 border-b border-hairline/40 px-2.5 py-1.5">
            <h3 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{t("fileComments.title")}</h3>
            {open > 0 && <button type="button" data-file-comments-send onClick={() => queueFileComments(threadId, path)}
              className="ui-button ui-button-sm ui-button-pill gap-1.5">
              <Send size={13} aria-hidden="true" />{t("fileComments.send")}
            </button>}
          </header>
          <ol className="min-h-0 overflow-y-auto">
            {comments.map((comment) => (
              <li key={comment.id} data-file-comment={comment.status} className={cn("flex items-start gap-2 border-b border-hairline/30 px-2.5 py-2 last:border-b-0", comment.status === "resolved" && "opacity-55")}>
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] text-ink-tertiary">{fileCommentPlaceLabel(comment.anchor)} · {t(`fileComments.${comment.status}`)}{comment.moved && comment.status !== "resolved" && ` · ${t("fileComments.moved")}`}{comment.gone && ` · ${t("fileComments.gone")}`}</p>
                  <blockquote dir="auto" className="mt-0.5 line-clamp-2 border-s-2 border-accent/60 ps-2 text-[13px] text-ink-secondary">{comment.quote}</blockquote>
                  {comment.note && <p dir="auto" className="mt-1 text-[13px] whitespace-pre-wrap break-words text-ink">{comment.note}</p>}
                </div>
                {comment.status === "resolved"
                  ? <button type="button" className="table-action" aria-label={t("fileComments.reopen")} title={t("fileComments.reopen")} onClick={() => setFileCommentStatus(threadId, comment.id, "open")}><Undo2 size={14} /></button>
                  : <button type="button" className="table-action" aria-label={t("fileComments.resolve")} title={t("fileComments.resolve")} onClick={() => setFileCommentStatus(threadId, comment.id, "resolved")}><Check size={14} /></button>}
                <button type="button" className="table-action" aria-label={t("fileComments.remove")} title={t("fileComments.remove")} onClick={() => removeFileComment(threadId, comment.id)}><X size={14} /></button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
