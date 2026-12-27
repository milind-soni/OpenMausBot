// What the person pointed at in a bot's page, handed to the bot with their message. Every field is the page's own
// word (its scripts can describe any element any way), so it reaches the model only inside a records block.
import { z } from "zod";

import type { AppPointedRef } from "../shared/app.ts";
import { DESIGN_LIMITS } from "../shared/app-frame/design.ts";
import { isPointRange, POINT_LIMITS, pointedLabel, type PointRange } from "../shared/app-frame/point.ts";
import type { BrowserPick } from "../shared/browser-pick.ts";
import type { ScreenPick } from "../shared/screen-pick.ts";
import type { DemonstrationPick } from "../shared/demonstration.ts";
import { CELLS, FILE_COMMENT_LIMITS, fileCommentPlace } from "../shared/file-comment.ts";
import { appRow } from "./chat-apps.ts";
import { browserBlock, browserPickSchema, browserRef } from "./pointed-browser.ts";
import { screenBlock, screenPickSchema, screenRef } from "./pointed-screen.ts";
import { demonstrationBlock, demonstrationPickSchema, demonstrationRef } from "./pointed-demonstration.ts";
import type { AgentCardStore } from "./chat-widgets.ts";
import { clean, recordsBlock, recordsText } from "./records-block.ts";
import { PICTURE_NOTE, withoutPictures } from "./page-edits.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";
import { userError, type UserError } from "./user-errors.ts";

const part = z.object({
  appId: z.string().regex(/^[\w-]{1,128}$/),
  rev: z.number().int().min(0).max(1_000_000),
  tag: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  role: z.string().max(40),
  text: z.string().max(POINT_LIMITS.selection * 2),
  selector: z.string().min(1).max(POINT_LIMITS.selector * 2),
  html: z.string().max(POINT_LIMITS.html * 2),
  range: z.custom<PointRange>(isPointRange).optional(),
  note: z.string().max(POINT_LIMITS.note * 2).optional(),
  design: z.string().min(1).max(DESIGN_LIMITS.pageBytes).optional(),
}).strict().refine(({ range, text }) => range
  ? Boolean(clean(text, POINT_LIMITS.selection)) && Array.from(text).length <= POINT_LIMITS.selection
  : text.length <= POINT_LIMITS.text * 2);
const offset = z.number().int().min(0).max(FILE_COMMENT_LIMITS.offset);
const fileComment = z.object({
  kind: z.literal("file"),
  threadId: z.string().min(1).max(200),
  path: z.string().min(1).max(FILE_COMMENT_LIMITS.path),
  quote: z.string().min(1).max(FILE_COMMENT_LIMITS.quote * 2),
  before: z.string().max(FILE_COMMENT_LIMITS.context * 2),
  after: z.string().max(FILE_COMMENT_LIMITS.context * 2),
  anchor: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("lines"), startLine: offset.min(1), endLine: offset.min(1), start: offset, end: offset }).strict(),
    z.object({ kind: z.literal("page"), page: z.number().int().min(1).max(100_000) }).strict(),
    z.object({ kind: z.literal("cells"), sheet: z.string().min(1).max(FILE_COMMENT_LIMITS.sheet * 2), cells: z.string().regex(CELLS) }).strict(),
    z.object({ kind: z.literal("passage") }).strict(),
  ]),
  note: z.string().max(FILE_COMMENT_LIMITS.note * 2),
}).strict().refine(({ quote, path, anchor }) => Boolean(clean(quote, FILE_COMMENT_LIMITS.quote)) && Boolean(clean(path, FILE_COMMENT_LIMITS.path))
  && (anchor.kind !== "lines" || (anchor.endLine >= anchor.startLine && anchor.end > anchor.start))
  && (anchor.kind !== "cells" || Boolean(clean(anchor.sheet, FILE_COMMENT_LIMITS.sheet))));
const parts = z.array(z.union([fileComment, browserPickSchema, screenPickSchema, demonstrationPickSchema, part])).min(1).max(POINT_LIMITS.perMessage);
type PagePick = z.infer<typeof part>;
type Comment = z.infer<typeof fileComment>;
type Item = PagePick | Comment | BrowserPick | ScreenPick | DemonstrationPick;

const BAD = `pointed must list 1 to ${POINT_LIMITS.perMessage} parts of a page, the browser or the screen, screen recordings, or comments on files in this conversation.`;
const ELSEWHERE = "a comment on a file can only be sent in the conversation it was made in.";
const FILE_NOTE = "While writing this message the person left comments on files. Each quote is the file's text where they commented; act on their comments.";

const isComment = (item: Item): item is Comment => "kind" in item && item.kind === "file";
const isBrowser = (item: Item): item is BrowserPick => "kind" in item && item.kind === "browser";
const isScreen = (item: Item): item is ScreenPick => "kind" in item && item.kind === "screen";
const isDemonstration = (item: Item): item is DemonstrationPick => "kind" in item && item.kind === "demonstration";

function place(anchor: Comment["anchor"]): string {
  const words = fileCommentPlace(anchor.kind === "cells" ? { ...anchor, sheet: clean(anchor.sheet, FILE_COMMENT_LIMITS.sheet) } : anchor);
  return words ? `, ${words}` : "";
}

function fileBlock(comments: ReadonlyArray<{ comment: Comment; number: number }>): string {
  const lines = comments.map(({ comment, number }) => `${number}. file ${clean(comment.path, FILE_COMMENT_LIMITS.path)}${place(comment.anchor)}; quote: ${clean(comment.quote, FILE_COMMENT_LIMITS.quote)}`);
  // The comments are the person's own words, typed beside each quote, so they sit outside the files' records.
  const notes = comments.flatMap(({ comment, number }) => (comment.note.trim() ? [`${number}. ${clean(comment.note, FILE_COMMENT_LIMITS.note)}`] : []));
  return [
    FILE_NOTE,
    recordsBlock("the files the person commented on, quoting where each comment sits", lines),
    ...(notes.length ? ["The person's comments, by number:", ...notes] : []),
  ].join("\n");
}

function fileRefs(threadId: string, comments: readonly Comment[]): AppPointedRef[] {
  const language = conversationLanguage(threadId);
  const byPath = new Map<string, Comment[]>();
  for (const comment of comments) byPath.set(comment.path, [...(byPath.get(comment.path) ?? []), comment]);
  return [...byPath].map(([path, list]) => {
    const name = clean(path.split(/[\\/]/).pop() || path, 40);
    const notes = list.map((comment) => comment.note.trim()).filter(Boolean).join("; ");
    const count = list.length === 1 ? serverLine(language, "server.fileComments.one", { file: name }) : serverLine(language, "server.fileComments.many", { count: list.length, file: name });
    return { appId: "", label: clean(`${count}${notes ? `: ${notes}` : ""}`, 200) };
  });
}
const NOTE = "While writing this message the person pointed at parts of your page. To change them, call show_html with that page's app_id.";

const BUILD = "is the design the person chose to build. Build it for real where their message says, with the project's own components and tokens where it has them, and match its words, sizes and colours; don't redraw the page.";

function chosenDesign(html: string, name: string, number: number): string {
  return `${number} ${BUILD} ${PICTURE_NOTE}\n${recordsText(`the design "${clean(name, 60)}", its HTML`, withoutPictures(html), DESIGN_LIMITS.html)}`;
}

const carries = (value: unknown, kind: string): boolean => Array.isArray(value) && value.some((item) => typeof item === "object" && item !== null && (item as { kind?: unknown }).kind === kind);

export function carriesFileComment(value: unknown): boolean {
  return carries(value, "file");
}

/** A screen recording says what the person wants by itself: it may go without words. */
export function carriesDemonstration(value: unknown): boolean {
  return carries(value, "demonstration");
}

export type Pointed = { ok: true; block: string; refs: AppPointedRef[] } | ({ ok: false; status: 400 | 404; error: string } & Partial<UserError>);

/** Security invariant: a pick's words reach the model only through recordsBlock. null when nothing was pointed at. */
export function preparePointed(store: Pick<AgentCardStore, "messagesFor">, threadId: string, value: unknown): Pointed | null {
  if (value === undefined || value === null) return null;
  const parsed = parts.safeParse(value);
  if (!parsed.success) return { ok: false, status: 400, error: BAD };
  if (parsed.data.some((item) => isComment(item) && item.threadId !== threadId)) return { ok: false, status: 400, error: ELSEWHERE };
  // Numbered across the whole message, as the composer's chips and the page's outlines are.
  const byPage = new Map<string, Array<{ pick: PagePick; number: number }>>();
  const comments: Array<{ comment: Comment; number: number }> = [];
  const browser: Array<{ pick: BrowserPick; number: number }> = [];
  const screen: Array<{ pick: ScreenPick; number: number }> = [];
  const shown: Array<{ pick: DemonstrationPick; number: number }> = [];
  parsed.data.forEach((item, index) => {
    if (isComment(item)) comments.push({ comment: item, number: index + 1 });
    else if (isBrowser(item)) browser.push({ pick: item, number: index + 1 });
    else if (isScreen(item)) screen.push({ pick: item, number: index + 1 });
    else if (isDemonstration(item)) shown.push({ pick: item, number: index + 1 });
    else byPage.set(item.appId, [...(byPage.get(item.appId) ?? []), { pick: item, number: index + 1 }]);
  });
  const blocks: string[] = [];
  for (const [appId, picks] of byPage) {
    const row = appRow(store, threadId, appId);
    if (!row || row.app.source !== "html") return { ok: false, status: 404, ...userError("serverError.page.notHere") };
    const title = clean(row.app.title, 80);
    const current = (row.app.rev ?? 0) + 1;
    const versions = [...new Set(picks.map(({ pick }) => pick.rev + 1))].map((version) => `version ${version}`).join(" and ");
    const lines = picks.map(({ pick, number }) => {
      const element = `${number}. <${pick.tag}>${pick.role ? ` role ${pick.role}` : ""}`;
      if (pick.design) return `${element}; the design ${pick.text}, chosen to be built; selector: ${pick.selector}`;
      if (pick.range) return `${element}; selected text: ${pick.text}; selector: ${pick.selector}; text offsets: ${pick.range.start}–${pick.range.end}; version ${pick.rev + 1}`;
      return `${element}; text: ${pick.text || "(none)"}; selector: ${pick.selector}; html: ${pick.html}`;
    });
    // The notes are the person's own words, typed beside each chip, so they sit outside the page's records.
    const notes = picks.flatMap(({ pick, number }) => (pick.note?.trim() ? [`${number}. ${clean(pick.note, POINT_LIMITS.note)}`] : []));
    blocks.push([
      `Page app_id "${appId}" (now version ${current}); the person was looking at ${versions}.`,
      recordsBlock(`the page "${title}", describing what the person pointed at`, lines),
      ...(notes.length ? ["The person's notes on those parts, by number:", ...notes] : []),
      ...picks.flatMap(({ pick, number }) => (pick.design ? [chosenDesign(pick.design, pick.text, number)] : [])),
    ].join("\n"));
  }
  return {
    ok: true,
    block: `${blocks.length ? `${NOTE}\n${blocks.join("\n")}\n\n` : ""}${browser.length ? `${browserBlock(browser)}\n\n` : ""}${screen.length ? `${screenBlock(screen)}\n\n` : ""}${shown.length ? `${demonstrationBlock(shown)}\n\n` : ""}${comments.length ? `${fileBlock(comments)}\n\n` : ""}`,
    refs: [
      ...parsed.data.flatMap((item) => (isComment(item) ? [] : [isBrowser(item) ? browserRef(item) : isScreen(item) ? screenRef(item) : isDemonstration(item) ? demonstrationRef(item) : { appId: item.appId, label: pointedLabel(item) ?? `<${item.tag}>` }])),
      ...fileRefs(threadId, comments.map(({ comment }) => comment)),
    ],
  };
}
