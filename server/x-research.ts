// X research: the x_* agents tools' only way out, through treg (treg.to). With the person's own treg key it calls treg
// directly, billed to their treg balance; otherwise it calls the MausBot Cloud Admin's relay, which calls treg on our
// account for paying Cloud plans within each plan's monthly calls. It hands back compact posts and profiles, never a
// scraper's raw JSON, and turns every failure into an XResearchError carrying a sentence a bot can pass on.
//
// Each job calls the cheapest scraper treg lists for it, with its paging and sort options; when that one is down, it
// falls back once to treg's routed endpoint, which works through the other scrapers in turn. Scrapers name the same
// fields differently, so rows are read through short alias lists.
import { parseXIncludedUsage, type XIncludedUsage } from "../shared/x-connector.ts";
import type { ServiceCredential } from "./included-services.ts";

/** Posts one call may return. Fifty compact posts stay under the agents
 * server's result cap. */
export const MAX_POSTS = 50;
export const DEFAULT_POSTS = 20;
const REPLIES_PAGE = 20;
const MAX_PAGES = 3;
const TEXT_LIMIT = 1_500;
const QUOTE_LIMIT = 300;
const ARTICLE_TITLE_LIMIT = 300;
const ARTICLE_LIMIT = 18_000;
const REPLIES_RESERVE = 6_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Longer than the relay's own 30 s with treg (openmaus-cloud X_TIMEOUT_MS): the relay's answer, counted or given
 * back, arrives before this side gives up and falls back to a second, also counted, call. */
export const X_CLIENT_TIMEOUT_MS = 35_000;
/** Characters an answer may take: under the agents server's 24,000-character
 * cap (server/tool-results.ts), so the bot never needs tool_result_read for
 * it. Long posts can push 50 of them past that, so trailing ones are dropped
 * and `more` says so. */
const RESULT_BUDGET = 22_000;

/** treg catalog ids: the cheapest scraper for each job, then treg's routed
 * endpoint for the same job (identity fields only, one page). The relay serves
 * exactly these (openmaus-cloud X_ENDPOINTS). */
export const TREG_X_ENDPOINTS = {
  search: "anyapi.x.search.posts",
  searchRouted: "treg.x.search.posts",
  userPosts: "anyapi.x.user.posts",
  userPostsRouted: "treg.x.user.posts",
  post: "anyapi.twitter.tweet",
  replies: "anyapi.x.post.comments",
  repliesRouted: "treg.x.post.comments",
  profile: "treg.x.user.profile",
} as const;

/** `off`: research is not on for this account (the plan's relay said so), not a failure a retry fixes. */
export type XResearchErrorCode = "bad_input" | "bad_key" | "no_credit" | "rate_limited" | "not_found" | "unavailable" | "in_progress" | "off";
export const TREG_TOP_UP_URL = "https://treg.to";

/** Every sentence a bot or the Settings page can be shown about X research. */
export const X_MESSAGES = {
  noKey: "Research isn't set up on this server. Add a treg key in Settings → AI → Other services, or use a paid MausBot Cloud plan.",
  botOff: "Research is off for this bot. Turn it on in this bot's settings under Access.",
  keyChanged: "The research key changed while this request ran, so it stopped before using the old one. Try again.",
  badKey: "Sign in to MausBot Cloud again in Settings to use X research.",
  ownBadKey: "treg rejected your key. Check it in Settings → AI → Other services.",
  /** A Cloud home's relay token is the Admin's to replace; the person has no sign-in to redo there. */
  homeBadKey: "X research isn't connected on this Cloud right now. It comes with your plan, so there is nothing to sign in to: try again later, and tell MausBot support if it keeps happening.",
  noPlan: "X research comes with MausBot Cloud plans, and this account's plan isn't active.",
  rateLimited: "X research is busy right now. Try again in a moment.",
  badRequest: "That X research request was refused. Check the query, handle or post link.",
  unavailable: "X research is temporarily unavailable. Try again shortly.",
  postNotFound: "That X post was not found. It may be deleted or private.",
  accountNotFound: (handle: string) => `No X account named @${handle}.`,
  /** After the relay's sentence that the month's included calls are used up. */
  addOwnKey: "Add your own treg key to keep going.",
} as const;

export class XResearchError extends Error {
  readonly code: XResearchErrorCode;
  constructor(code: XResearchErrorCode, message: string) {
    super(message);
    this.name = "XResearchError";
    this.code = code;
  }
}

export interface XQuoted { url: string; author: string; text: string; articleTitle?: string; articleMarkdown?: string }
export interface XPost {
  id: string;
  url: string;
  author: string;
  authorName?: string;
  createdAt?: string;
  text: string;
  articleTitle?: string;
  articleMarkdown?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
  quotes?: number;
  views?: number;
  isReply?: boolean;
  quoted?: XQuoted;
}
/** `newestId` and `more` come first so they survive any cut. */
export interface XPostList { newestId?: string; more: boolean; posts: XPost[] }
export interface XPostWithReplies { post: XPost; replies?: XPost[]; moreReplies?: boolean }
export interface XProfile {
  handle: string;
  name?: string;
  bio?: string;
  location?: string;
  website?: string;
  followers?: number;
  following?: number;
  posts?: number;
  verified?: boolean;
  createdAt?: string;
  url: string;
}
export interface XPostRef { id: string; handle?: string }

export interface XResearchClient {
  search(input: { query: string; sort: "latest" | "top"; limit: number; sinceId?: string }): Promise<XPostList>;
  userPosts(input: { handle: string; limit: number; sinceId?: string; includeReplies: boolean }): Promise<XPostList>;
  post(input: { id: string; handle?: string; replies: boolean }): Promise<XPostWithReplies>;
  profile(handle: string): Promise<XProfile>;
}

type Row = Record<string, unknown>;

const POST_ID = /^\d{1,25}$/;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const X_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
/** First path parts that are X's own pages, never an account. */
const RESERVED = new Set(["i", "home", "search", "explore", "settings", "notifications", "messages", "hashtag", "intent", "share", "compose", "login", "signup", "tos", "privacy"]);

/** An X link, with or without https:// typed in front; null for anything
 * else (a bare handle, or a link to another site). */
function xUrl(value: string): URL | null {
  const withScheme = /^(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(value) ? `https://${value}` : value;
  try {
    return new URL(withScheme);
  } catch {
    return null;
  }
}

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function at(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRow(current)) return undefined;
    current = current[key];
  }
  return current;
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function firstCount(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return undefined;
}

/** A digit string, or a number JSON has not already rounded. */
function idOf(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && POST_ID.test(value)) return value;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  }
  return undefined;
}

/** "@maus", "maus" or an x.com profile link (https:// optional) → "maus";
 * anything else, X's own pages included, → null. */
export function normalizeHandle(raw: string): string | null {
  let value = raw.trim();
  const url = xUrl(value);
  if (url) {
    if (!X_HOSTS.has(url.hostname)) return null;
    value = url.pathname.split("/").filter(Boolean)[0] ?? "";
  }
  value = value.replace(/^@/, "");
  return HANDLE.test(value) && !RESERVED.has(value.toLowerCase()) ? value : null;
}

/** A post id, and the author's handle when the link names one, from a bare id
 * or an x.com / twitter.com status link. */
export function parsePostRef(raw: string): XPostRef | null {
  const value = raw.trim();
  if (POST_ID.test(value)) return { id: value };
  const url = xUrl(value);
  if (!url || !X_HOSTS.has(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const status = parts.indexOf("status");
  const id = status >= 0 ? parts[status + 1] : undefined;
  if (!id || !POST_ID.test(id)) return null;
  const handle = status === 1 && HANDLE.test(parts[0]!) && !RESERVED.has(parts[0]!.toLowerCase()) ? parts[0] : undefined;
  return handle ? { id, handle } : { id };
}

/** Cut at a code point, so an emoji is never split in half. */
function clip(value: string, limit: number): string {
  const points = Array.from(value);
  return points.length <= limit ? value : `${points.slice(0, limit).join("")}…`;
}

function codeFenceFor(code: string): string {
  let longest = 0;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function entityKey(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function readEntityMap(raw: unknown): Map<string, Row> {
  const map = new Map<string, Row>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRow(entry)) continue;
      const key = entityKey(entry.key);
      if (key === undefined) continue;
      map.set(key, isRow(entry.value) ? entry.value : entry);
    }
  } else if (isRow(raw)) {
    for (const [key, entry] of Object.entries(raw)) {
      if (!isRow(entry)) continue;
      map.set(key, isRow(entry.value) ? entry.value : entry);
    }
  }
  return map;
}

function entityLinkUrl(entity: Row): string | undefined {
  const type = typeof entity.type === "string" ? entity.type.toUpperCase() : "";
  if (type !== "LINK") return undefined;
  const data = isRow(entity.data) ? entity.data : entity;
  return firstText(data.url)?.trim();
}

function escapeLinkLabel(label: string): string {
  return label.replace(/\r?\n/g, " ").replace(/[\\[\]]/g, "\\$&");
}

function escapeLinkUrl(url: string): string {
  return url
    .replace(/\s/g, "%20")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Accumulates text up to `budget + 1` UTF-16 units while deferring trailing whitespace until non-whitespace follows. */
function createBoundedText(budget: number, trimLeading: boolean) {
  const cap = Math.max(0, budget) + 1;
  const parts: string[] = [];
  let committed = 0;
  let pendingSpace = "";
  let hasContent = false;

  const takeCapped = (text: string, room: number): string => {
    if (text.length <= room) return text;
    const cut = room > 0 && isHighSurrogate(text.charCodeAt(room - 1)) ? room + 1 : room;
    return text.slice(0, cut);
  };

  const commit = (text: string) => {
    if (!text || committed >= cap) return;
    const piece = takeCapped(text, cap - committed);
    parts.push(piece);
    committed += piece.length;
  };

  const bufferSpace = (space: string) => {
    if (!space || committed >= cap) return;
    const room = cap - committed - pendingSpace.length;
    if (room > 0) pendingSpace += takeCapped(space, room);
  };

  return {
    full: () => committed >= cap,
    push(chunk: string) {
      if (!chunk || committed >= cap) return;
      const firstNonSpace = chunk.search(/\S/);
      if (firstNonSpace === -1) {
        if (!trimLeading || hasContent) bufferSpace(chunk);
        return;
      }
      const trimmedEnd = chunk.trimEnd();
      const tailSpace = chunk.slice(trimmedEnd.length);
      const core = trimLeading && !hasContent ? trimmedEnd.slice(firstNonSpace) : trimmedEnd;
      if (pendingSpace) {
        commit(pendingSpace);
        pendingSpace = "";
      }
      commit(core);
      hasContent = true;
      if (tailSpace) bufferSpace(tailSpace);
    },
    finish: () => (hasContent ? parts.join("") : ""),
  };
}

function applyInlineLinks(text: string, rawRanges: unknown, entities: Map<string, Row>, remainingUnits: number): string {
  if (!Array.isArray(rawRanges) || !rawRanges.length || !entities.size) return text.trim();
  const ranges: Array<{ offset: number; end: number; url: string }> = [];
  for (const range of rawRanges) {
    if (!isRow(range)) continue;
    const key = entityKey(range.key);
    if (key === undefined) continue;
    const entity = entities.get(key);
    const url = entity ? entityLinkUrl(entity) : undefined;
    if (!url) continue;
    const offset = range.offset;
    const length = range.length;
    if (typeof offset !== "number" || typeof length !== "number" || !Number.isInteger(offset) || !Number.isInteger(length)) continue;
    if (offset < 0 || length <= 0 || offset + length > text.length) continue;
    const end = offset + length;
    if (offset > 0 && isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1))) continue;
    if (end < text.length && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) continue;
    ranges.push({ offset, end, url });
  }
  if (!ranges.length) return text.trim();
  ranges.sort((a, b) => a.offset - b.offset || b.end - a.end);
  const kept: typeof ranges = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.offset < cursor) continue;
    kept.push(range);
    cursor = range.end;
  }

  const buf = createBoundedText(remainingUnits, true);
  let pos = 0;
  for (const { offset, end, url } of kept) {
    if (buf.full()) break;
    if (offset > pos) buf.push(text.slice(pos, offset));
    if (buf.full()) break;
    const span = text.slice(offset, end);
    const trimmedStart = span.trimStart();
    const lead = span.slice(0, span.length - trimmedStart.length);
    const inner = trimmedStart.trimEnd();
    const trail = trimmedStart.slice(inner.length);
    if (!inner || inner === url) {
      buf.push(span);
    } else {
      buf.push(lead);
      buf.push(`[${escapeLinkLabel(inner)}](${escapeLinkUrl(url)})`);
      buf.push(trail);
    }
    pos = end;
  }
  if (!buf.full() && pos < text.length) buf.push(text.slice(pos));
  return buf.finish();
}

function articleMarkdown(value: unknown): string | undefined {
  // Leading blank lines are padding, but the first line's indentation can start a Markdown code block.
  return firstText(value)?.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

function entityMarkdown(entity: Row): string | undefined {
  const type = typeof entity.type === "string" ? entity.type.toUpperCase() : "";
  const data = isRow(entity.data) ? entity.data : entity;
  if (type === "MARKDOWN" || typeof data.markdown === "string") return articleMarkdown(data.markdown);
  if (type === "CODE_BLOCK" || typeof data.code === "string") {
    const code = typeof data.code === "string" ? data.code.replace(/\r\n/g, "\n").trimEnd() : "";
    if (!code) return undefined;
    const lang = typeof data.language === "string" ? data.language.replace(/[^A-Za-z0-9_+-]/g, "") : "";
    const fence = codeFenceFor(code);
    return `${fence}${lang}\n${code}\n${fence}`;
  }
  if (type === "LINK") return firstText(data.url)?.trim();
  if (type === "TWEET") {
    const tweetId = idOf(data.tweetId, data.tweet_id, data.id);
    return tweetId ? `https://x.com/i/status/${tweetId}` : undefined;
  }
  if (type === "MEDIA") return firstText(data.caption)?.trim();
  return undefined;
}

/** Render an X Article's Draft.js content_state (blocks + entityMap) into plain Markdown, stopping once past `limit`. */
function renderDraftJsMarkdown(content: unknown, limit: number): string | undefined {
  if (!isRow(content) || !Array.isArray(content.blocks)) return undefined;
  const entities = readEntityMap(content.entityMap ?? content.entity_map);
  const renderedEntities = new Map<string, string | undefined>();
  // Each Unicode code point uses at most 2 UTF-16 code units, so stopping past `2 * limit + 2`
  // guarantees `clip(..., limit)` sees the exact prefix while bounding memory on repeated entities.
  const maxUnits = Math.max(0, limit) * 2 + 2;
  let out = "";
  let prevKind: "ul" | "ol" | "block" | null = null;
  let codeBuf: ReturnType<typeof createBoundedText> | null = null;
  let codeLineCount = 0;
  let orderedIndex = 0;

  const push = (kind: "ul" | "ol" | "block", chunk: string) => {
    if (!chunk || out.length > maxUnits) return;
    const joiner = prevKind === null ? "" : prevKind !== "block" && prevKind === kind ? "\n" : "\n\n";
    const next = joiner + chunk;
    const room = maxUnits - out.length + 1;
    if (next.length > room) {
      const cut = room > 0 && isHighSurrogate(next.charCodeAt(room - 1)) ? room + 1 : room;
      out += next.slice(0, cut);
    } else {
      out += next;
    }
    prevKind = kind;
  };

  const flushCode = () => {
    if (!codeBuf) return;
    const code = codeBuf.finish();
    codeBuf = null;
    codeLineCount = 0;
    if (!code) return;
    const fence = codeFenceFor(code);
    push("block", `${fence}\n${code}\n${fence}`);
  };

  for (const rawBlock of content.blocks) {
    if (out.length > maxUnits) break;
    if (!isRow(rawBlock)) continue;
    const type = typeof rawBlock.type === "string" ? rawBlock.type : "unstyled";
    const text = typeof rawBlock.text === "string" ? rawBlock.text : "";
    if (type === "code-block") {
      orderedIndex = 0;
      if (!codeBuf) codeBuf = createBoundedText(Math.max(0, maxUnits - out.length + 2), false);
      if (codeLineCount > 0) codeBuf.push("\n");
      codeBuf.push(text.replace(/\r\n/g, "\n"));
      codeLineCount += 1;
      continue;
    }
    flushCode();
    if (out.length > maxUnits) break;
    if (type !== "ordered-list-item") orderedIndex = 0;

    if (type === "atomic") {
      const ranges = Array.isArray(rawBlock.entityRanges) ? rawBlock.entityRanges : [];
      const seen = new Set<string>();
      let emitted = false;
      for (const range of ranges) {
        if (out.length > maxUnits) break;
        if (!isRow(range)) continue;
        const key = entityKey(range.key);
        if (key === undefined || seen.has(key)) continue;
        seen.add(key);
        const entity = entities.get(key);
        if (entity && !renderedEntities.has(key)) renderedEntities.set(key, entityMarkdown(entity));
        const rendered = renderedEntities.get(key);
        if (rendered) {
          push("block", rendered);
          emitted = true;
        }
      }
      if (!emitted) {
        const fallback = text.trim();
        if (fallback) push("block", fallback);
      }
      continue;
    }

    const trimmed = applyInlineLinks(text, rawBlock.entityRanges, entities, Math.max(0, maxUnits - out.length + 2));
    if (!trimmed) continue;
    if (type === "header-one") push("block", `# ${trimmed}`);
    else if (type === "header-two") push("block", `## ${trimmed}`);
    else if (type === "header-three") push("block", `### ${trimmed}`);
    else if (type === "header-four") push("block", `#### ${trimmed}`);
    else if (type === "blockquote") push("block", trimmed.replace(/\r?\n/g, "\n").split("\n").map((line) => `> ${line}`).join("\n"));
    else if (type === "unordered-list-item") push("ul", `- ${trimmed}`);
    else if (type === "ordered-list-item") {
      orderedIndex += 1;
      push("ol", `${orderedIndex}. ${trimmed}`);
    } else {
      push("block", trimmed);
    }
  }
  flushCode();

  return out || undefined;
}

function extractArticle(row: Row, limit: number): { title?: string; markdown?: string } | undefined {
  const articleRaw = [
    at(row, "article", "article_results", "result"),
    at(row, "article_results", "result"),
    row.article,
  ].find(isRow);
  if (!articleRaw) return undefined;
  const title = firstText(articleRaw.title)?.trim();
  const body = renderDraftJsMarkdown(articleRaw.content_state ?? articleRaw.contentState ?? articleRaw.content, limit)
    ?? articleMarkdown(articleRaw.markdown)
    ?? firstText(articleRaw.plain_text, articleRaw.plainText, articleRaw.preview_text, articleRaw.previewText)?.trim();
  if (!title && !body) return undefined;
  return {
    ...(title ? { title: clip(title, ARTICLE_TITLE_LIMIT) } : {}),
    ...(body ? { markdown: clip(body, limit) } : {}),
  };
}

/** Trim `articleMarkdown` when JSON escaping pushes a single post past `budget`. */
function fitArticleBudget(post: XPost, budget: number): XPost {
  if (!post.articleMarkdown || JSON.stringify(post).length <= budget) return post;
  const points = Array.from(post.articleMarkdown);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate: XPost = { ...post, articleMarkdown: `${points.slice(0, mid).join("")}…` };
    if (JSON.stringify(candidate).length <= budget) low = mid;
    else high = mid - 1;
  }
  if (low > 0) return { ...post, articleMarkdown: `${points.slice(0, low).join("")}…` };
  const { articleMarkdown: _drop, ...rest } = post;
  return rest;
}

/** Unix seconds (or milliseconds), or a date string, as ISO time. */
function timeOf(value: unknown): string | undefined {
  const n = firstCount(value);
  const when = n !== undefined ? new Date(n < 1e12 ? n * 1000 : n) : typeof value === "string" ? new Date(value) : undefined;
  return when && !Number.isNaN(when.getTime()) ? when.toISOString() : undefined;
}

/** The author's own post page whenever the author is known: scrapers often
 * give x.com/i/web/status/<id>, and a link without the handle sends a bot to
 * its browser to find out whose post it is, which defeats paying for treg. */
function postUrl(id: string, handle: string | undefined, given: string | undefined): string {
  return handle ? `https://x.com/${handle}/status/${id}` : given ?? `https://x.com/i/status/${id}`;
}

/** One post from any scraper's row, or null when it has no usable id.
 * Undefined fields are dropped by JSON.stringify, so a field a scraper left
 * out never reaches the bot as a made-up zero. */
export function toPost(raw: unknown, knownHandle?: string, options?: { articleLimit?: number }): XPost | null {
  if (!isRow(raw)) return null;
  // X's own GraphQL rows keep most fields under `legacy`; a field on the row
  // itself wins.
  const row: Row = { ...(isRow(raw.legacy) ? raw.legacy : {}), ...raw };
  const id = idOf(row.id_str, row.rest_id, row.id, row.tweet_id);
  if (!id) return null;
  const user = at(row, "core", "user_results", "result");
  const handle = firstText(
    row.authorUsername, row.authorHandle, row.username, row.screen_name,
    at(row, "author", "userName"), at(row, "author", "username"), at(row, "author", "screen_name"), at(row, "author", "handle"),
    at(row, "user", "screen_name"), at(row, "user", "username"),
    at(user, "legacy", "screen_name"), at(user, "core", "screen_name"),
    knownHandle,
  )?.replace(/^@/, "");
  const quotedRaw = [row.quoted, row.quotedTweet, row.quoted_tweet, row.quoted_status, at(row, "quoted_status_result", "result")].find(isRow);
  const quoted = quotedRaw ? toPost(quotedRaw, undefined, { articleLimit: QUOTE_LIMIT }) : null;
  const article = extractArticle(row, options?.articleLimit ?? TEXT_LIMIT);
  return {
    id,
    url: postUrl(id, handle, firstText(row.url)),
    author: handle ? `@${handle}` : "@unknown",
    authorName: firstText(row.authorName, at(row, "author", "name"), at(row, "user", "name"), at(user, "legacy", "name"), at(user, "core", "name")),
    createdAt: timeOf(row.createdUtc ?? row.created_at ?? row.createdAt),
    text: clip(firstText(at(row, "note_tweet", "note_tweet_results", "result", "text"), row.full_text, row.text) ?? "", TEXT_LIMIT),
    ...(article?.title ? { articleTitle: article.title } : {}),
    ...(article?.markdown ? { articleMarkdown: article.markdown } : {}),
    likes: firstCount(row.likeCount, row.likes, row.favorite_count, row.like_count),
    reposts: firstCount(row.retweetCount, row.repostCount, row.retweets, row.retweet_count),
    replies: firstCount(row.replyCount, row.replies, row.reply_count),
    quotes: firstCount(row.quoteCount, row.quotes, row.quote_count),
    views: firstCount(row.viewCount, row.views, at(row, "views", "count"), row.view_count),
    isReply: typeof row.isReply === "boolean" ? row.isReply : undefined,
    quoted: quoted
      ? {
          url: quoted.url,
          author: quoted.author,
          text: clip(quoted.text, QUOTE_LIMIT),
          ...(quoted.articleTitle ? { articleTitle: quoted.articleTitle } : {}),
          ...(quoted.articleMarkdown ? { articleMarkdown: clip(quoted.articleMarkdown, QUOTE_LIMIT) } : {}),
        }
      : undefined,
  };
}

/** The rows of a catalog answer ({output: {data: {items | tweets}}}) or a
 * routed one ({output: {posts | comments}}). */
function rowsOf(answer: Row): unknown[] {
  const output = at(answer, "output");
  for (const list of [at(output, "data", "items"), at(output, "data", "tweets"), at(output, "posts"), at(output, "comments"), at(output, "data", "replies")]) {
    if (Array.isArray(list)) return list;
  }
  return [];
}

function cursorOf(answer: Row): string | undefined {
  const output = at(answer, "output");
  return firstText(at(output, "data", "nextCursor"), at(output, "next_cursor"), at(output, "nextCursor"));
}

/** How many leading posts fit in `budget` characters of JSON. */
function fitting(posts: XPost[], budget: number): number {
  let used = 0;
  for (let i = 0; i < posts.length; i++) {
    used += JSON.stringify(posts[i]).length + 1;
    if (used > budget) return i;
  }
  return posts.length;
}

function newestOf(posts: XPost[]): string | undefined {
  let newest: bigint | undefined;
  for (const post of posts) {
    const id = BigInt(post.id);
    if (newest === undefined || id > newest) newest = id;
  }
  return newest?.toString();
}

/** An HTTP refusal from treg as one of the sentences in X_MESSAGES. */
export function errorFor(status: number, body: unknown): XResearchError {
  // The relay's own refusals (openmaus-cloud server/cloud-services.ts); a 5xx
  // there is a scraper or our treg account, never the person's to fix.
  if (status === 401 || status === 403) return new XResearchError("bad_key", X_MESSAGES.badKey);
  if (status === 402) return new XResearchError("no_credit", X_MESSAGES.noPlan);
  if (status === 422) return new XResearchError("bad_input", X_MESSAGES.badRequest);
  if (status === 429) {
    // The month's allowance: the relay's sentence names the plan, the number and the reset date.
    const said = at(body, "message");
    return new XResearchError("rate_limited", at(body, "error") === "quota_exceeded" && typeof said === "string" && said.length <= 300 ? `${said} ${X_MESSAGES.addOwnKey}` : X_MESSAGES.rateLimited);
  }
  // treg itself is rate-limiting (the relay keeps the call counted): another scraper through the same account would
  // only count against the plan again, so this is no outage to fall back from.
  if (status === 503 && at(body, "error") === "overloaded") return new XResearchError("rate_limited", X_MESSAGES.rateLimited);
  return new XResearchError("unavailable", X_MESSAGES.unavailable);
}

const unavailable = () => new XResearchError("unavailable", X_MESSAGES.unavailable);

/** What treg's own refusal says, from its JSON `detail` (a sentence, or `{error, message}`) or `message`. */
function tregDetail(body: unknown): string | undefined {
  const said = firstText(at(body, "detail"), at(body, "detail", "message"), at(body, "message"), at(body, "detail", "error"), at(body, "error"));
  return said?.replace(/\s+/g, " ").trim().slice(0, 300);
}

const micro = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
export const dollarsText = (usd: number) => `$${usd >= 0.01 || usd === 0 ? usd.toFixed(2) : usd.toPrecision(2)}`;

/** A refusal from treg itself, on the person's own key, as the sentence treg means: nothing here limits that key. */
export function tregErrorFor(status: number, body: unknown, headers?: Headers): XResearchError {
  const detail = tregDetail(body);
  const callId = headers?.get("x-treg-call-id")?.trim();
  if ((status === 401 || status === 403) && !callId) return new XResearchError("bad_key", X_MESSAGES.ownBadKey);
  if (status === 402) {
    const balance = micro(at(body, "balance_micro") ?? at(body, "detail", "balance_micro"));
    const needs = micro(at(body, "estimated_cost_micro") ?? at(body, "detail", "estimated_cost_micro"));
    const link = firstText(at(body, "topup_url"), at(body, "detail", "topup_url"));
    const topUp = link && /^https:\/\/[^\s"<>]{1,300}$/.test(link) ? link : TREG_TOP_UP_URL;
    const amounts = balance === null ? "" : ` (balance ${dollarsText(balance / 1_000_000)}${needs ? `, this call needs about ${dollarsText(needs / 1_000_000)}` : ""})`;
    return new XResearchError("no_credit", `Your treg balance is too low for this call${amounts}. Top up at ${topUp}, then try again.`);
  }
  if (status === 404) {
    const near = at(body, "detail", "did_you_mean");
    const suggestions = Array.isArray(near) ? near.filter((id): id is string => typeof id === "string").slice(0, 5) : [];
    return new XResearchError("not_found", `${detail ?? "treg has no such endpoint."}${suggestions.length ? ` Did you mean ${suggestions.join(", ")}?` : ""}`);
  }
  if (status === 409) return new XResearchError("in_progress", "That call is still running at treg. Try it again in a moment.");
  if (status === 410) return new XResearchError("unavailable", "That call finished at treg, but its answer wasn't kept. Run it again.");
  if (status === 422) return new XResearchError("bad_input", `treg refused that request${detail ? `: ${detail}` : ". Check its parameters."}`);
  if (status === 429 || status === 503) {
    const wait = Number(at(body, "retry_after_s") ?? at(body, "detail", "retry_after_s") ?? headers?.get("retry-after"));
    const when = Number.isFinite(wait) && wait > 0 ? `Try again in ${Math.ceil(wait)} seconds.` : "Try again shortly.";
    const what = status === 429 ? "treg is rate-limiting this call" : "treg is busy right now";
    return new XResearchError(status === 429 ? "rate_limited" : "unavailable", `${what}${detail ? ` (${detail})` : ""}. ${when}`);
  }
  if (status < 500 && callId) return new XResearchError("bad_input", `The provider refused that request (HTTP ${status})${detail ? `: ${detail}` : "."}`);
  return new XResearchError("unavailable", `treg couldn't complete that request (HTTP ${status})${detail ? `: ${detail}` : ""}. Try again shortly.`);
}

/** Read the body in chunks and give up the moment it crosses the cap. */
export async function readCapped(response: Response): Promise<string> {
  const announced = Number(response.headers.get("content-length") ?? 0);
  if (announced > MAX_BODY_BYTES) throw unavailable();
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw unavailable();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The cheapest scraper first; only an outage (not a bad token, an empty
 * balance or a malformed request) earns the routed fallback. */
async function withFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
  try {
    return await primary();
  } catch (error) {
    if (error instanceof XResearchError && error.code === "unavailable") return fallback();
    throw error;
  }
}

interface ListOptions {
  limit: number;
  sinceId?: string;
  /** Newest-first lists stop paging once a page shows a post already seen. */
  newestFirst: boolean;
  keepReplies: boolean;
  /** Send limit and cursor (catalog endpoints; routed ones take neither). */
  paged: boolean;
  /** Pages to follow at most; each page is a billed call. */
  pages: number;
  /** Rows that do not name their author (an account's own timeline). */
  knownHandle?: string;
}

/** The headers that carry a research credential: the person's own key as treg's `X-Treg-Token`, the plan's relay
 * token as a bearer. Security: nothing else about the credential leaves here. */
export function tregAuthHeaders(credential: ServiceCredential): Record<string, string> {
  return credential.included ? { authorization: `Bearer ${credential.token}` } : { "x-treg-token": credential.token };
}

/** `url` and `token` are the relay's (OMB_CLOUD_X_URL, or a desktop's from its Cloud sign-in), or, with `own`, treg's
 * own base URL and the person's treg key. */
export function createXRelayClient(options: { url: string; token: string; own?: boolean; fetcher?: typeof fetch; timeoutMs?: number; assertAllowed?: () => void }): XResearchClient {
  const fetcher = options.fetcher ?? fetch;
  const base = options.url.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? X_CLIENT_TIMEOUT_MS;
  const auth = tregAuthHeaders({ token: options.token, api: base, included: options.own !== true });

  async function send(path: string, body: Row): Promise<Row> {
    let status: number;
    let ok: boolean;
    let raw: string;
    let headers: Headers;
    options.assertAllowed?.();
    try {
      const response = await fetcher(`${base}${path}`, {
        method: "POST",
        headers: { ...auth, accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      ok = response.ok;
      headers = response.headers;
      raw = await readCapped(response);
    } catch (error) {
      if (error instanceof XResearchError) throw error;
      throw unavailable();
    }
    let parsed: unknown = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!ok) throw options.own ? tregErrorFor(status, parsed, headers) : errorFor(status, parsed);
    if (!isRow(parsed)) throw unavailable();
    return parsed;
  }

  const call = (endpoint: string, body: Row) => send(`/call/${endpoint}`, body);

  async function list(endpoint: string, body: Row, opts: ListOptions): Promise<XPostList> {
    const since = opts.sinceId === undefined ? undefined : BigInt(opts.sinceId);
    const posts: XPost[] = [];
    const postIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let more = false;
    for (let page = 0; page < opts.pages; page++) {
      const answer = await call(endpoint, opts.paged ? { ...body, limit: opts.limit, ...(cursor ? { cursor } : {}) } : body);
      const rows = rowsOf(answer);
      // The page is paid for, so every row is read: an old post can sit among
      // new ones (a pinned post, or a retweet a scraper lists under the
      // original's id). An old post past the first row ends the paging.
      let reachedSeen = false;
      rows.forEach((raw, index) => {
        const post = toPost(raw, opts.knownHandle);
        if (!post || (!opts.keepReplies && post.isReply === true)) return;
        if (since !== undefined && BigInt(post.id) <= since) {
          if (opts.newestFirst && index > 0 && at(raw, "isPinned") !== true) reachedSeen = true;
          return;
        }
        if (!postIds.has(post.id)) {
          postIds.add(post.id);
          posts.push(post);
        }
      });
      cursor = cursorOf(answer);
      more = Boolean(cursor) && rows.length > 0 && !reachedSeen;
      if (!more || posts.length >= opts.limit) break;
      // A provider may repeat its cursor; do not pay for the same page again.
      if (cursor && cursors.has(cursor)) break;
      if (cursor) cursors.add(cursor);
    }
    if (posts.length > opts.limit) {
      posts.length = opts.limit;
      more = true;
    }
    const fit = fitting(posts, RESULT_BUDGET);
    if (fit < posts.length) {
      posts.length = fit;
      more = true;
    }
    return { newestId: newestOf(posts), more, posts };
  }

  return {
    search({ query, sort, limit, sinceId }) {
      const q = sinceId === undefined ? query : `${query} since_id:${sinceId}`;
      return withFallback(
        () => list(TREG_X_ENDPOINTS.search, { query: q, queryType: sort === "top" ? "Top" : "Latest" }, { limit, sinceId, newestFirst: sort === "latest", keepReplies: true, paged: true, pages: MAX_PAGES }),
        () => list(TREG_X_ENDPOINTS.searchRouted, { q }, { limit, sinceId, newestFirst: false, keepReplies: true, paged: false, pages: 1 }),
      );
    },
    userPosts({ handle, limit, sinceId, includeReplies }) {
      const shared = { limit, sinceId, keepReplies: includeReplies, knownHandle: handle };
      return withFallback(
        () => list(TREG_X_ENDPOINTS.userPosts, { handle }, { ...shared, newestFirst: true, paged: true, pages: MAX_PAGES }),
        () => list(TREG_X_ENDPOINTS.userPostsRouted, { username: handle }, { ...shared, newestFirst: false, paged: false, pages: 1 }),
      );
    },
    async post({ id, handle, replies }) {
      const url = handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`;
      const answer = await call(TREG_X_ENDPOINTS.post, { url });
      const rawPost = at(answer, "output", "found") === false ? null : toPost(at(answer, "output", "data"), handle, { articleLimit: ARTICLE_LIMIT });
      if (!rawPost) throw new XResearchError("not_found", X_MESSAGES.postNotFound);
      const envelope = 64;
      const totalBudget = RESULT_BUDGET - envelope;
      if (!replies) return { post: fitArticleBudget(rawPost, totalBudget) };
      const page = await withFallback(
        () => list(TREG_X_ENDPOINTS.replies, { url }, { limit: REPLIES_PAGE, newestFirst: false, keepReplies: true, paged: true, pages: 1 }),
        () => list(TREG_X_ENDPOINTS.repliesRouted, { tweet_id: id }, { limit: REPLIES_PAGE, newestFirst: false, keepReplies: true, paged: false, pages: 1 }),
      );
      const { articleMarkdown: _article, ...basePost } = rawPost;
      const baseLen = JSON.stringify(basePost).length;
      const naturalReplyBudget = totalBudget - JSON.stringify(rawPost).length;
      const reservedReplyBudget = Math.min(REPLIES_RESERVE, Math.max(0, totalBudget - baseLen));
      const replyBudget = Math.max(naturalReplyBudget, reservedReplyBudget);
      const fit = fitting(page.posts, Math.max(0, replyBudget - 2));
      const keptReplies = page.posts.slice(0, fit);
      const post = fitArticleBudget(rawPost, Math.max(0, totalBudget - JSON.stringify(keptReplies).length));
      return { post, replies: keptReplies, moreReplies: page.more || fit < page.posts.length };
    },
    async profile(handle) {
      // Routed already: treg tries each scraper and answers one normalized
      // shape, `username` null when every one missed.
      const answer = await call(TREG_X_ENDPOINTS.profile, { username: handle });
      const out = at(answer, "output");
      const username = firstText(at(out, "username"))?.replace(/^@/, "");
      if (!username) throw new XResearchError("not_found", X_MESSAGES.accountNotFound(handle));
      const verified = at(out, "is_verified");
      return {
        handle: `@${username}`,
        name: firstText(at(out, "name")),
        bio: firstText(at(out, "description")),
        location: firstText(at(out, "location")),
        website: firstText(at(out, "website")),
        followers: firstCount(at(out, "followers")),
        following: firstCount(at(out, "following")),
        posts: firstCount(at(out, "posts_count")),
        verified: typeof verified === "boolean" ? verified : undefined,
        createdAt: timeOf(at(out, "created_at")),
        url: `https://x.com/${username}`,
      };
    },
  };
}

/** This month's included X calls from the plan's relay (`GET <relay>/usage`, no treg call), or null when it can't say:
 * an own key (treg counts nothing of ours), a relay that refused or doesn't serve it, or an answer of another shape.
 * Security: the relay token goes only to the relay, as with every call. */
export async function readIncludedXUsage(credential: ServiceCredential, options: { fetcher?: typeof fetch; timeoutMs?: number } = {}): Promise<XIncludedUsage | null> {
  if (!credential.included) return null;
  try {
    const response = await (options.fetcher ?? fetch)(`${credential.api.replace(/\/+$/, "")}/usage`, {
      headers: { ...tregAuthHeaders(credential), accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const raw = await readCapped(response);
    return response.ok ? parseXIncludedUsage(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/** The X client for a research credential: straight to treg with the person's own key, else through the plan's relay. */
export function createXClient(credential: ServiceCredential, options: { fetcher?: typeof fetch; timeoutMs?: number; assertAllowed?: () => void } = {}): XResearchClient {
  return createXRelayClient({ url: credential.api, token: credential.token, own: !credential.included, ...options });
}
