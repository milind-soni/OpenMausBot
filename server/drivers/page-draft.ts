// The page a bot is writing into show_html, read from the call's unfinished input so the chat can draw it as it is
// written. Claude Code streams a call's input as it is generated; an engine that sends a call whole has no draft.
import { redactSecretsInText } from "../redact.ts";
import type { PageDraftFields } from "../../shared/runtime-events.ts";

const TOOL = "mcp__agents__show_html";
const FRAME_MS = 250;
/** The most of the time between two frames that masking a long page may take. */
const MASK_SHARE = 0.1;
const TITLE_CHARS = 80;
const APP_ID = /^[\w-]{1,128}$/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };

/** The top-level fields of a JSON object that arrives in pieces: strings as far as they have come, other values as text. */
export class PartialFields {
  readonly text = new Map<string, string>();
  readonly closed = new Set<string>();
  private depth = 0;
  private key = "";
  private reading: "key" | "value" | null = null;
  private quoted = false;
  private escape = "";

  feed(json: string): void {
    let run = "";
    const keep = () => {
      if (run && this.reading === "key") this.key += run;
      else if (run && this.reading === "value") this.text.set(this.key, (this.text.get(this.key) ?? "") + run);
      run = "";
    };
    for (const char of json) {
      if (this.escape) {
        this.escape += char;
        if (this.escape[1] === "u" && this.escape.length < 6) continue;
        run += this.escape[1] === "u" ? String.fromCharCode(parseInt(this.escape.slice(2), 16) || 0xfffd) : ESCAPES[char] ?? char;
        this.escape = "";
      } else if (this.quoted) {
        if (char === "\\") this.escape = char;
        else if (char !== "\"") run += char;
        else {
          keep();
          this.quoted = false;
          if (this.reading === "value") this.end();
        }
      } else if (char === "\"") {
        this.quoted = true;
        if (this.depth === 1 && this.reading === "value") this.text.set(this.key, "");
      } else if (char === "{" || char === "[") {
        this.depth += 1;
        if (this.depth === 1) this.start();
        else if (this.depth === 2) this.reading = null;
      } else if (char === "}" || char === "]") {
        keep();
        if (this.depth === 1 && this.reading === "value") this.end();
        this.depth -= 1;
      } else if (this.depth === 1) {
        if (char === ",") {
          keep();
          if (this.reading === "value") this.end();
          this.start();
        } else if (char === ":") this.reading = "value";
        else if (this.reading === "value" && !/\s/.test(char)) run += char;
      }
    }
    keep();
  }

  private start(): void {
    this.key = "";
    this.reading = "key";
  }

  private end(): void {
    this.closed.add(this.key);
    this.reading = null;
  }
}

/** Security: only whole words leave, since half of a secret is not recognised as one; a private key waits for its end. */
export function settledHtml(html: string, whole: boolean): string {
  if (whole) return html;
  const cut = Math.max(html.lastIndexOf(">"), html.search(/\s\S*$/)) + 1;
  const settled = html.slice(0, cut);
  const key = settled.lastIndexOf("-----BEGIN");
  return key >= 0 && !/-----END [A-Z ]*-----/.test(settled.slice(key)) ? settled.slice(0, key) : settled;
}

const sharedStart = (one: string, other: string): number => {
  const end = Math.min(one.length, other.length);
  let at = 0;
  while (at < end && one.charCodeAt(at) === other.charCodeAt(at)) at += 1;
  return at;
};

interface Draft {
  id: string;
  fields: PartialFields;
  sent: string;
  begun: boolean;
  nextAt: number;
}

const drafts = new WeakMap<object, Map<number, Draft>>();

function frame(draft: Draft, whole: boolean, now: () => number): PageDraftFields | null {
  const { text, closed } = draft.fields;
  const html = text.get("html");
  if (html === undefined || (!whole && now() < draft.nextAt)) return null;
  const began = now();
  const next = redactSecretsInText(settledHtml(html, whole || closed.has("html")));
  draft.nextAt = now() + Math.max(FRAME_MS, (now() - began) / MASK_SHARE);
  if (!draft.begun && !next.includes("data-artboard")) return null;
  const at = sharedStart(draft.sent, next);
  if (!whole && draft.begun && at === next.length && at === draft.sent.length) return null;
  draft.sent = next;
  draft.begun = true;
  const appId = closed.has("app_id") ? text.get("app_id")!.trim() : "";
  const title = closed.has("title") ? redactSecretsInText(text.get("title")!).replace(/\s+/g, " ").trim().slice(0, TITLE_CHARS) : "";
  return {
    type: "page.draft", itemId: draft.id, at, html: next.slice(at), ...(title ? { title } : {}),
    ...(APP_ID.test(appId) ? { appId } : {}), ...(text.get("add") === "true" ? { add: true as const } : {}), ...(whole ? { done: true as const } : {}),
  };
}

/** One Claude stream event of the main agent. `owner` keys the open calls (one CLI session). */
export function claudePageDraft(owner: object, event: unknown, now: () => number = Date.now): PageDraftFields | null {
  const ev = event as { type?: unknown; index?: unknown; content_block?: any; delta?: any } | null;
  if (ev?.type === "message_start") drafts.delete(owner);
  if (typeof ev?.index !== "number") return null;
  if (ev.type === "content_block_start") {
    const block = ev.content_block;
    if (block?.type !== "tool_use" || block.name !== TOOL || typeof block.id !== "string") return null;
    const open = drafts.get(owner) ?? new Map<number, Draft>();
    drafts.set(owner, open.set(ev.index, { id: block.id, fields: new PartialFields(), sent: "", begun: false, nextAt: 0 }));
    return null;
  }
  const open = drafts.get(owner);
  const draft = open?.get(ev.index);
  if (!draft) return null;
  if (ev.type === "content_block_stop") {
    open!.delete(ev.index);
    return frame(draft, true, now);
  }
  if (ev.type !== "content_block_delta" || ev.delta?.type !== "input_json_delta" || typeof ev.delta.partial_json !== "string") return null;
  draft.fields.feed(ev.delta.partial_json);
  return frame(draft, false, now);
}
