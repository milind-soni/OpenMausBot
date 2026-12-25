import { createHash, randomBytes } from "node:crypto";
import { PAGE_ID, type PublishedPageCard, type PublishedPageVisibility } from "../../shared/published-page.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { PageBundleError, pageSignature, pageSource, readPageBundle, skippedNote, stillReadable, type PageBundle } from "./bundle.ts";
import { liveFiles } from "./live.ts";
import type { PagesCall, PagesClient, PagesFailure, PageUsage } from "./client.ts";
import type { PublishedPageFiles } from "./owner-files.ts";
import type { PagesStore, PublishedPageRecord } from "./store.ts";

/** What a publish or unpublish comes to: the sentence for the bot (or the person's card), and whether it failed. */
export interface PageOutcome { status: number; text: string; card?: PublishedPageCard }

export interface PublishInput {
  botId: string;
  threadId: string;
  path: string;
  title: string;
  /** An existing page to update; without it, a page this bot already published from the same file or folder is updated. */
  pageId?: string;
  /** The bot's own folders: nothing outside them is read. */
  roots: readonly string[];
  /** Puts a card in the conversation the tool was called from; its message id, or null when the conversation is gone. A live
   * card comes with the files published, so it can show the page itself. */
  post: (text: string, card: PublishedPageCard, bundle?: PageBundle) => string | null;
  /** The bot's tool call: nothing is sent to the pages service once its turn has ended or its request is gone. */
  call?: PagesCall;
  /** Publish it again by itself whenever its folder changes; kept as it was for a page published before when omitted. */
  live?: boolean;
  /** Who may open it; kept as it was for a page published before when omitted, and public for a new page. */
  visibility?: PublishedPageVisibility;
}

const TITLE_MAX = 200;
const TITLE_REQUIRED: PageOutcome = { status: 400, text: "title is required: a short name for the page." };
const pageTitle = (raw: string) => redactSecretsInText(raw.trim()).slice(0, TITLE_MAX);
const usageWords = (usage: PageUsage) => `${usage.pages} of ${usage.limit} pages`;
const uploadDigest = (title: string, files: PageBundle["files"]) => createHash("sha256").update(JSON.stringify([
  title, files.map(({ path, data }) => JSON.stringify([path, createHash("sha256").update(data).digest("hex")])).sort(),
])).digest("hex");

/** The message text every client shows, the card's own words for one that doesn't draw it. */
export function cardText(card: PublishedPageCard): string {
  if (card.state === "limit") return card.message ?? "This account's pages are used up.";
  if (card.state === "unpublished") return `Unpublished “${card.title}”. Its link no longer opens.`;
  if (card.uncertain) return `“${card.title}” may be live: ${card.url}. Unpublish it to remove it.`;
  if (card.visibility === "owner") return `“${card.title}” is published for you: ${card.url}. Only you can open it.`;
  return `Published “${card.title}”: ${card.url}${card.usage ? ` (${usageWords(card.usage)})` : ""}`;
}

/** A publish, with the folder's fingerprint when a live republish took it before reading the files. */
type LivePublish = Pick<PublishInput, "botId" | "threadId" | "title" | "pageId" | "post" | "call" | "live" | "visibility"> & { signature?: string | null; refresh?: true };

/** Owner-only pages are kept on this server, under the owner's sign-in, instead of being uploaded to the pages Worker. */
const ownerPageId = () => randomBytes(16).toString("hex");

/** A live page is published again at most this often, however often its folder changes. */
const LIVE_MIN_MS = 60_000;
/** A live page whose folder can't be published as it is (no index.html, over a limit) waits this long before another try. */
const LIVE_BROKEN_MS = 10 * 60_000;

const failureStatus: Record<PagesFailure["reason"], number> = { sign_in: 403, limit: 402, rate_limited: 429, gone: 410, refused: 400, unavailable: 503 };

/** The call's turn has ended (Stop, or it settled): nothing local changes. A card's own buttons have no call and always run. */
function stopped(call: PagesCall | undefined): PageOutcome | null {
  call?.assertActive?.();
  return call?.signal?.aborted ? { status: 503, text: "The request was stopped before the page changed. Ask again when you want it published." } : null;
}

export function createPagePublisher(deps: {
  client: PagesClient;
  store: PagesStore;
  /** The owner-only pages' files, kept on this server. */
  files: PublishedPageFiles;
  /** The address this server answers at, which an owner-only page's link names; a path alone when there is none. */
  pageOrigin?: () => string | null;
  /** Re-draws a card already in a conversation (an unpublished page's). */
  patch: (threadId: string, messageId: string, text: string, card: PublishedPageCard) => void;
  /** The folders the bot may read in the conversation of the page's latest card; null once the bot is gone. */
  liveRoots?(botId: string, threadId: string): readonly string[] | null;
  /** True while the workspace is being backed up, restored or moved: live pages wait. */
  paused?(): boolean;
  /** Whether anyone besides this server's own person can ask its bots; omitted counts as yes. */
  severalPeople?(): boolean;
}) {
  const { client, store } = deps;
  /** Security: a page's id is in its public link, so where several people ask the bots, another bot's page is not this
   * bot's to change, switch or take down. One person's own bots work on each other's pages. */
  const foreignPage = (pageId: string | undefined, botId: string | undefined): PageOutcome | null => {
    if (!pageId || !botId || deps.severalPeople?.() === false) return null;
    const record = store.get(pageId);
    return record && record.botId !== botId ? { status: 404, text: "No page with that id was published by this bot. Only the bot that published a page can change it or take it down." } : null;
  };
  // A conversation shows the plan's limit card once: asked again there, the bot is told and passes it on in words.
  const limitShown = new Set<string>();

  // One publish at a time per bot and source, so two at once can't both find no page and each create one; an update also
  // queues on its page. An unpublish waits for both, so an update's late answer can't bring back its record. Always the
  // source's queue before the page's.
  const queues = new Map<string, Promise<unknown>>();
  const pageKey = (pageId: string) => `page:${pageId}`;
  const serially = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return run;
  };

  const markUnpublished = (pageId: string, usage: PageUsage | null): PublishedPageCard | null => {
    const record = store.forget(pageId);
    if (!record) return null;
    const card: PublishedPageCard = { state: "unpublished", title: record.title, pageId, url: record.url,
      ...(record.visibility ? { visibility: record.visibility } : {}), ...(usage ? { usage } : {}) };
    for (const shown of record.cards) {
      try { deps.patch(shown.threadId, shown.messageId, cardText(card), card); } catch { /* A conversation deleted since keeps nothing to re-draw. */ }
    }
    return card;
  };

  const pages = {
    async publish(input: PublishInput): Promise<PageOutcome> {
      if (!pageTitle(input.title)) return TITLE_REQUIRED;
      if (input.pageId !== undefined && !PAGE_ID.test(input.pageId)) return { status: 400, text: "page_id must be the id of a page you published, from its link." };
      const foreign = foreignPage(input.pageId, input.botId);
      if (foreign) return foreign;
      let bundle, signature: string | null = null;
      try {
        // A live page's fingerprint is taken before its files are read, so a change made during the read is published next.
        const source = await pageSource(input.path, input.roots);
        const remembered = input.pageId ? store.get(input.pageId) : store.fromSource(input.botId, source);
        if (input.live ?? remembered?.live === true) signature = await pageSignature(source);
        bundle = await readPageBundle(input.path, input.roots);
      } catch (error) {
        if (error instanceof PageBundleError) return { status: error.status, text: error.message };
        throw error;
      }
      return publishBundle({ ...input, signature }, bundle);
    },

    /** A page built here rather than read from a folder (a chat page the person publishes from the preview); `source`
     * keeps its link across publishes. */
    async publishFiles(input: Pick<PublishInput, "botId" | "threadId" | "title" | "pageId" | "post" | "visibility"> & { source: string; files: PageBundle["files"] }): Promise<PageOutcome> {
      return publishBundle(input, { source: input.source, files: input.files, bytes: input.files.reduce((sum, file) => sum + file.data.byteLength, 0), skipped: [] });
    },

  };

  // A live republish names its page, so it takes only the page's queue.
  function publishBundle(input: LivePublish, bundle: PageBundle): Promise<PageOutcome> {
    const onPage = () => {
      const fromSource = store.fromSource(input.botId, bundle.source);
      const resumingSwitch = input.pageId && input.visibility === "public" && fromSource?.pendingCreate?.replaces === input.pageId ? fromSource.pageId : undefined;
      const target = resumingSwitch ?? input.pageId ?? fromSource?.pageId;
      return target ? serially(pageKey(target), () => publishNow(input, bundle, target)) : publishNow(input, bundle);
    };
    const switchesOwner = input.pageId && input.visibility === "public" && store.get(input.pageId)?.visibility === "owner";
    return input.pageId && !switchesOwner ? onPage() : serially(JSON.stringify([input.botId, bundle.source]), onPage);
  }

  async function publishNow(input: LivePublish, bundle: PageBundle, target?: string): Promise<PageOutcome> {
    const title = pageTitle(input.title);
    if (!title) return TITLE_REQUIRED;
    // A republish that waited its turn behind an unpublish, or a publish that turned live off, is no longer wanted.
    if (input.refresh && !(input.pageId && store.get(input.pageId)?.live)) return { status: 409, text: "The page is no longer live." };
    const remembered = target ? store.get(target) : null;
    const visibility = input.visibility ?? remembered?.visibility ?? "public";
    const live = input.live ?? remembered?.live === true;
    const signature = live ? input.signature ?? null : null;
    const files = live ? liveFiles(bundle.files) : bundle.files;
    const ownerUrl = (pageId: string) => `${(deps.pageOrigin?.() ?? "").replace(/\/+$/, "")}/api/published-pages/${pageId}/`;
    // A page whose link moved (a visibility switch, or a public page that was replaced) updates every card that shows it.
    const patchOtherCards = (record: PublishedPageRecord | null, card: PublishedPageCard, messageId: string | null) => {
      for (const shown of record?.cards ?? []) {
        if (shown.threadId === input.threadId && shown.messageId === messageId) continue;
        try { deps.patch(shown.threadId, shown.messageId, cardText(card), card); } catch { /* A conversation deleted since keeps nothing to re-draw. */ }
      }
    };
    if (visibility === "owner") {
      const pageId = target ?? ownerPageId(), url = ownerUrl(pageId);
      const halted = stopped(input.call);
      if (halted) return halted;
      try {
        deps.files.save(pageId, files);
      } catch {
        return { status: 500, text: "The page couldn't be saved on this server. Check that its data folder has room, then ask again." };
      }
      // A public page becomes owner-only only once its public copy is gone; until then the request is refused and the page
      // stays as it was. An explicit page id may name a public page another device published, which this server has no
      // record of: its public copy is taken down too, or the request is refused.
      if (remembered ? remembered.visibility !== "owner" : target !== undefined) {
        let taken: Awaited<ReturnType<PagesClient["unpublish"]>>;
        try {
          taken = await client.unpublish(remembered?.pageId ?? target!, input.call);
        } catch (error) {
          deps.files.remove(pageId);
          throw error;
        }
        if (!taken.ok && taken.reason !== "gone") {
          deps.files.remove(pageId);
          return { status: failureStatus[taken.reason], text: `The page could not be made owner-only: ${taken.message}` };
        }
        if (remembered) store.forgetPublic(remembered.pageId);
      }
      const card: PublishedPageCard = { state: "live", title, pageId, url, visibility: "owner" };
      const messageId = input.post(cardText(card), card, bundle);
      store.published({ pageId, url, title, botId: remembered?.botId ?? input.botId, source: bundle.source,
        ...(remembered && remembered.visibility !== "owner" ? { earlierCards: remembered.cards } : {}),
        card: messageId ? { threadId: input.threadId, messageId } : null, visibility: "owner", live, signature });
      if (remembered?.pageId !== pageId || remembered?.visibility !== "owner") patchOtherCards(remembered, card, messageId);
      const updated = Boolean(target) && remembered?.visibility === "owner";
      const lines = [
        updated ? `Updated “${title}” at the same link: ${url}` : `Published “${title}” for you only: ${url}`,
        "Only you can open it, on a device signed in to this server; anyone else who asks finds nothing. It is not on the public web and doesn't use this account's page limit.",
        "A card with the link, Copy link and Unpublish is in the chat. Publishing the same file or folder again updates this same link.",
        ...(live ? ["It is live: when a file in its folder changes, it is published again by itself (at most once a minute)."] : []),
        skippedNote(bundle.skipped),
      ];
      return { status: 200, text: lines.filter(Boolean).join("\n"), card };
    }
    // A page that may be public is recorded before its upload, so it can always be taken down. Its old fingerprint
    // stays, so a live page whose upload is uncertain is published again.
    let previousOwner = remembered?.visibility === "owner" ? remembered : remembered?.pendingCreate?.replaces
      ? store.get(remembered.pendingCreate.replaces) : null;
    const finishOwnerSwitch = (card: PublishedPageCard, messageId: string | null) => {
      if (!previousOwner) return;
      deps.files.remove(previousOwner.pageId);
      store.forgetOwner(previousOwner.pageId);
      patchOtherCards(previousOwner, card, messageId);
    };
    let replacedPublic: PublishedPageRecord | null = null;
    const uncertainRecord = (page: { pageId: string; url: string }, card: { threadId: string; messageId: string } | null) => {
      const existing = store.get(page.pageId);
      const pendingCreate = existing?.pendingCreate ?? (!existing ? { digest: uploadDigest(title, files), ...(previousOwner ? { replaces: previousOwner.pageId } : {}) } : undefined);
      return store.published({ ...page, title: existing?.pendingCreate ? existing.title : title, botId: remembered?.botId ?? input.botId,
        source: bundle.source, card, earlierCards: existing ? undefined : replacedPublic?.cards,
        uncertain: true, live, signature: remembered?.signature ?? null, pendingCreate });
    };
    let pending: string | undefined;
    const beforeUpload = (page: { pageId: string; url: string }) => {
      if (store.get(page.pageId)) return;
      uncertainRecord(page, null);
      pending = page.pageId;
    };
    // An owner-only page's id means nothing to the pages Worker: it is a public page from here on, with a new link.
    const remoteTarget = remembered?.visibility === "owner" ? undefined : target;
    const recovering = remembered?.pendingCreate ? remembered : null;
    const check = recovering ? await client.confirmCreatedPage(recovering.pageId, input.call) : null;
    if (check) {
      const halted = stopped(input.call);
      if (halted) return halted;
    }
    const recovered = check?.ok === true && recovering?.pendingCreate?.digest === uploadDigest(title, files);
    if (check?.ok && recovering && !recovered) {
      const card: PublishedPageCard = { state: "live", title: recovering.title, pageId: check.pageId, url: check.url };
      const earlierCards = previousOwner?.cards;
      finishOwnerSwitch(card, null);
      store.published({ ...recovering, url: check.url, card: null, earlierCards, pendingCreate: undefined, uncertain: false });
      previousOwner = null;
      patchOtherCards(recovering, card, null);
    }
    let result = check && !check.ok && recovering ? { ...check, uncertain: { pageId: recovering.pageId, url: recovering.url } }
      : recovered ? check : await client.publish({ title, files, ...(remoteTarget ? { pageId: remoteTarget } : {}), beforeUpload }, input.call);
    // The page this folder was published to before is gone (unpublished, or taken down): it gets a new link.
    if (!result.ok && result.reason === "gone" && !check && !input.pageId && remoteTarget) {
      replacedPublic = store.forgetPublic(remoteTarget);
      result = await client.publish({ title, files, beforeUpload }, input.call);
    }
    if (!result.ok) {
      if (result.uncertain) {
        const card: PublishedPageCard = { state: "live", title: store.get(result.uncertain.pageId)?.title ?? title, ...result.uncertain, uncertain: true };
        const messageId = input.post(cardText(card), card);
        uncertainRecord(result.uncertain, messageId ? { threadId: input.threadId, messageId } : null);
        return { status: failureStatus[result.reason], text: cardText(card), card };
      }
      if (pending) store.forget(pending);
      if (result.reason === "limit") {
        const card: PublishedPageCard = { state: "limit", title, message: result.message, ...(result.usage ? { usage: result.usage } : {}), ...(result.upgrade ? { upgrade: true } : {}),
          ...(result.plan ? { plan: result.plan } : {}) };
        if (limitShown.has(input.threadId)) return { status: 402, text: `${result.message} This conversation already shows it: give the person the file instead, in one sentence, and do not publish again.`, card };
        limitShown.add(input.threadId);
        if (limitShown.size > 500) limitShown.delete(limitShown.values().next().value!);
        input.post(cardText(card), card);
        return { status: 402, text: `${result.message} Tell the person this in your reply.`, card };
      }
      return { status: failureStatus[result.reason], text: result.message };
    }
    const card: PublishedPageCard = { state: "live", title, pageId: result.pageId, url: result.url, ...(result.usage ? { usage: result.usage } : {}) };
    const messageId = input.post(cardText(card), card, bundle);
    store.published({ pageId: result.pageId, url: result.url, title, botId: remembered?.botId ?? input.botId, source: bundle.source,
      ...(previousOwner ? { earlierCards: previousOwner.cards } : {}),
      card: messageId ? { threadId: input.threadId, messageId } : null, live, signature });
    finishOwnerSwitch(card, messageId);
    patchOtherCards(check ? remembered : replacedPublic, card, messageId);
    const updated = Boolean(target) && result.pageId === target;
    const lines = [
      recovered ? `Confirmed “${title}” is already published at ${result.url}`
        : updated ? `Updated “${title}” at the same link: ${result.url}` : `Published “${title}” at ${result.url}`,
      `Page id ${result.pageId}.${result.usage ? ` This account now has ${usageWords(result.usage)}.` : ""}`,
      "A card with the link, Copy link and Unpublish is in the chat. Publishing the same file or folder again updates this same link.",
      ...(live ? ["It is live: when a file in its folder changes, it is published again by itself (at most once a minute) and open copies reload."] : []),
      ...(result.badge ? ["Free pages carry a small “Made with MausBot” badge."] : []),
      skippedNote(bundle.skipped),
    ];
    return { status: 200, text: lines.filter(Boolean).join("\n"), card };
  }

  async function unpublishNow(pageId: string, call: PagesCall | undefined): Promise<PageOutcome> {
    const record = store.get(pageId);
    if (record?.visibility === "owner" || (!record && deps.files.has(pageId))) {
      const halted = stopped(call);
      if (halted) return halted;
      deps.files.remove(pageId);
      const card = markUnpublished(pageId, null)
        ?? { state: "unpublished" as const, title: pageId, pageId, visibility: "owner" as const };
      return { status: 200, text: `Unpublished${record ? ` “${record.title}”` : ""}. Its link no longer opens.`, card };
    }
    const title = record?.title;
    const result = await client.unpublish(pageId, call);
    if (!result.ok && result.reason !== "gone") return { status: failureStatus[result.reason], text: result.message };
    const card = markUnpublished(pageId, result.ok ? result.usage : null)
      ?? { state: "unpublished" as const, title: title ?? pageId, pageId, ...(result.ok && result.usage ? { usage: result.usage } : {}) };
    return { status: 200, text: result.ok ? `Unpublished${title ? ` “${title}”` : ""}. Its link no longer opens.` : "That page was already taken down.", card };
  }

  // When each live page may next be tried: one that fails to publish waits as long as one that changed, and one whose
  // folder can't be published as it is waits longer.
  const nextTry = new Map<string, number>();
  let refreshing = false;

  return {
    ...pages,

    /** Publishes each live page whose folder changed again, to the same link; how many were published. */
    async refreshLive(now = Date.now()): Promise<number> {
      if (refreshing || deps.paused?.()) return 0;
      refreshing = true;
      let changed = 0;
      try {
        for (const record of store.list().filter((each) => each.live)) {
          if (now < Math.max(record.updatedAt + LIVE_MIN_MS, nextTry.get(record.pageId) ?? 0)) continue;
          // The bot is gone or no longer has the folder: the page stays at its link as it is, and stops being republished.
          const threadId = record.cards.at(-1)?.threadId;
          if (deps.liveRoots && !(await stillReadable(record.source, threadId ? deps.liveRoots(record.botId, threadId) : null))) {
            store.published({ ...record, card: null, live: false }, record.updatedAt);
            continue;
          }
          const signature = await pageSignature(record.source);
          if (signature === null || signature === record.signature) continue;
          nextTry.set(record.pageId, now + LIVE_MIN_MS);
          let bundle;
          try {
            bundle = await readPageBundle(record.source, [record.source], undefined, { exactRoots: true });
          } catch (error) {
            if (!(error instanceof PageBundleError)) throw error;
            nextTry.set(record.pageId, now + LIVE_BROKEN_MS);
            continue;
          }
          if (bundle.source !== record.source) continue;
          // A backup or move began while the folder was read: nothing is sent; the folder is read again after it.
          if (deps.paused?.()) { nextTry.delete(record.pageId); break; }
          const outcome = await publishBundle({ botId: record.botId, threadId: "", title: record.title, pageId: record.pageId, post: () => null, live: true, signature, refresh: true }, bundle);
          if (outcome.status === 200) changed++;
          // Taken down elsewhere: its cards say so, and it stops being published.
          else if (outcome.status === 410) markUnpublished(record.pageId, null);
        }
      } catch (error) {
        console.error("pages: live page refresh failed", error);
      } finally {
        refreshing = false;
      }
      return changed;
    },

    /** Takes a page down, by its id or the file or folder it came from (with the bot's folders). */
    async unpublish(input: { pageId?: string; path?: string; botId?: string; roots?: readonly string[]; call?: PagesCall }): Promise<PageOutcome> {
      const pageId = input.pageId;
      if (pageId !== undefined && !PAGE_ID.test(pageId)) return { status: 400, text: "page_id must be the id of a page you published, from its link." };
      const takeDown = (id: string) => serially(pageKey(id), () => unpublishNow(id, input.call));
      if (!pageId && input.path && input.botId && input.roots) {
        const botId = input.botId;
        const notFound: PageOutcome = { status: 404, text: `No page was published from ${input.path}. Pass the page_id from its link instead.` };
        let source: string;
        try {
          source = await pageSource(input.path, input.roots);
        } catch (error) {
          if (!(error instanceof PageBundleError)) throw error;
          return notFound;
        }
        return serially(JSON.stringify([botId, source]), async () => {
          const record = store.fromSource(botId, source);
          return record ? takeDown(record.pageId) : notFound;
        });
      }
      if (!pageId) return { status: 400, text: "Pass the page_id of the page to unpublish, or the path it was published from." };
      const foreign = foreignPage(pageId, input.botId);
      if (foreign) return foreign;
      const record = store.get(pageId);
      return record ? serially(JSON.stringify([record.botId, record.source]), () => takeDown(pageId)) : takeDown(pageId);
    },
  };
}
export type PagePublisher = ReturnType<typeof createPagePublisher>;
