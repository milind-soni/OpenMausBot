import { devPreviewLinks, type DevPreviewLink } from "../../shared/dev-preview";
import { isLiveReply } from "@/state/live-reply";
import type { Message } from "@/state/store";
import { requestPanelPage } from "./page-open";

type OfferSource = Pick<Message, "id" | "role" | "kind" | "text" | "tool" | "publishedPage" | "template" | "steered">;

function addNew(links: DevPreviewLink[], more: readonly DevPreviewLink[]): DevPreviewLink[] {
  const added = more.filter((link) => !links.some((known) => known.port === link.port));
  return added.length ? [...links, ...added] : links;
}

/** The dev servers each finished bot reply offers to open, by message id: what the reply names, then what the work
 * before it in the same turn printed. Each port is offered once, under the newest reply that names it. */
export function devPreviewOffers(transcript: readonly OfferSource[]): Map<string, DevPreviewLink[]> {
  const offers = new Map<string, DevPreviewLink[]>();
  let work: DevPreviewLink[] = [];
  for (const message of transcript) {
    if (message.role === "user") { if (!message.steered) work = []; continue; }
    // A step clipped for the chat keeps the addresses it printed past the cut.
    const printed = message.tool?.previews?.join("\n") ?? message.tool?.output;
    if (printed) work = addNew(work, devPreviewLinks(printed));
    if (message.kind !== "text" || isLiveReply(message) || message.publishedPage || message.template) continue;
    const links = addNew(devPreviewLinks(message.text ?? ""), work);
    if (links.length) offers.set(message.id, links);
    work = [];
  }
  const offered = new Set<number>();
  for (const id of [...offers.keys()].reverse()) {
    const newest = offers.get(id)!.filter((link) => !offered.has(link.port));
    for (const link of newest) offered.add(link.port);
    if (newest.length) offers.set(id, newest);
    else offers.delete(id);
  }
  return offers;
}

type ShowBrowser = (action: { type: "toggleComputer"; open: true }) => void;

/** Opens the address in a new tab of the bot's own browser, on the machine that runs it, and shows that browser. */
export function openDevPreview(show: ShowBrowser, botId: string, url: string): void {
  requestPanelPage(botId, url);
  show({ type: "toggleComputer", open: true });
}
