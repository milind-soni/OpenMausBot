// What the person changed by hand in a bot's page, told to the bot with their next message, and the pictures in it.
import { createHash } from "node:crypto";

import type { AppPayload } from "../shared/app.ts";
import { DESIGN_LIMITS } from "../shared/app-frame/design.ts";
import type { AppDocs } from "./app-docs.ts";
import type { AgentCardStore } from "./chat-widgets.ts";
import { clean, recordsBlock, recordsText } from "./records-block.ts";
import type { Message } from "./store.ts";

const PICTURE = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/g;
const TOKEN = /mausbot-picture:([0-9a-f]{16})/g;
const tokenOf = (data: string) => createHash("sha256").update(data).digest("hex").slice(0, 16);

/** A page's HTML with each embedded picture as a short name, so it can be read; `restorePictures` puts them back. */
export function withoutPictures(html: string): string {
  return html.replace(PICTURE, (data) => `mausbot-picture:${tokenOf(data)}`);
}

/** A bot that rewrites a page sends the short names it was given; the pictures come from the page's own versions. */
export function restorePictures(html: string, versions: () => readonly string[]): string {
  if (html.search(TOKEN) === -1) return html;
  const pictures = new Map<string, string>();
  for (const version of versions()) for (const [data] of version.matchAll(PICTURE)) pictures.set(tokenOf(data), data);
  return html.replace(TOKEN, (token, id: string) => pictures.get(id) ?? token);
}

const NOTES = /<(aside)\b[^>]*\bdata-note\b[^>]*>[\s\S]*?<\/aside>|<(svg)\b[^>]*\bdata-drawing\b[^>]*>[\s\S]*?<\/svg>/gi;

/** Security: what people wrote and drew beside the designs is theirs, so a copy that leaves this app goes without it. */
export function withoutNotes(html: string): string {
  return html.replace(NOTES, "");
}

export const PICTURE_NOTE = "A picture shows as mausbot-picture:<id>; keep that text where the picture stays and show_html puts it back.";

type EditedRow = Message & { app: AppPayload & { edits: NonNullable<AppPayload["edits"]> } };

/** Security invariant: a page's words reach the model only through a records block. */
export function pageEditsBlock(
  store: Pick<AgentCardStore, "messagesFor" | "patchMessage">, threadId: string, docs?: Pick<AppDocs, "read">,
): { block: string; deliver(): void } | null {
  const rows = store.messagesFor(threadId).filter((message): message is EditedRow => message.kind === "app" && Boolean(message.app?.edits));
  if (!rows.length) return null;
  const blocks = rows.map((row) => {
    const { app } = row;
    const title = clean(app.title, 80);
    const html = docs?.read(app.doc)?.html;
    const source = html === undefined ? "" : withoutPictures(html);
    const whole = source.length > 0 && source.length <= DESIGN_LIMITS.html;
    return [
      `The person edited your page app_id "${row.id}" by hand; it is now version ${(app.rev ?? 0) + 1}. Keep their edits: work from this version, not from the one you sent. To change it, call show_html with that app_id.`
        + (app.live ? " It reloads from its folder, so put the same edits in the folder's index.html or the next reload undoes them." : ""),
      recordsBlock(`the page "${title}", listing what the person changed`, app.edits.changes.map((change, index) => `${index + 1}. ${change}`)),
      whole ? `${PICTURE_NOTE}\n${recordsText(`the page "${title}", its HTML now`, source, DESIGN_LIMITS.html)}` : "Its HTML is too long to include; make the same changes in your own copy.",
    ].join("\n");
  });
  const taken = rows.map((row) => ({ id: row.id, at: row.app.edits.at }));
  return {
    block: `${blocks.join("\n")}\n\n`,
    deliver() {
      for (const { id, at } of taken) {
        const row = store.messagesFor(threadId).find((message) => message.id === id);
        if (row?.app?.edits?.at !== at) continue;
        const { edits: _told, ...app } = row.app;
        store.patchMessage(threadId, id, { app });
      }
    },
  };
}
