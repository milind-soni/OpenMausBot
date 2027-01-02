import { offerWarmSnapshot } from "../harness/warm-snapshot.ts";
import { WARM_HEADER } from "../../shared/warm-snapshot.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { basename, join } from "node:path";
import { buffer as readWhole } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";

import type { BotsResponse, SearchResponse, ThreadListGuards, WireBot, WireGroup } from "../../shared/wire.ts";
import { serverPrompt } from "../../shared/room-threads.ts";
import { NO_SUCH_BOT } from "../../shared/bot-read.ts";
import { closeUnfinishedCodeFence } from "../../shared/markdown-code-fence.ts";
import { defaultBotPerson } from "../../shared/default-bot.ts";
import { ownChatIn } from "../../shared/own-chat.ts";
import { KEPT_ORIGINALS_DIR, keptOriginal } from "../attachment-originals.ts";
import {
  ATTACHMENTS_DIR, attachmentExists, attachmentStorageUsage, clearAttachments, deleteAttachment, extensionForMime, FILE_MAX_BYTES, IMAGE_MAX_BYTES,
  openAttachment, parseAudioRange, saveFile, saveImageUpload, validateAttachmentUploadId, type SavedAttachment,
} from "../attachments.ts";
import { saveXmindUpload, XMIND_MIME } from "../xmind.ts";
import { deliveredCopy } from "../bot-attachment.ts";
import { memberGroup, type PathSubject, type Viewer, type VisibleSet } from "../bot-visibility.ts";
import { readDepartmentMeta } from "../section-context.ts";
import { pageBotTasks, withoutFinishedRuns } from "../thread-paging.ts";
import { asksForActiveRuns, asksForThreadPages, narrowedBot } from "./thread-pages.ts";
import type { ComputerControl } from "../computer-control.ts";
import { speakerOf, type PersonName } from "../replies.ts";
import type { Coordinator } from "../coordinator.ts";
import type { WorkspaceAccess } from "../enterprise.ts";
import type { GroupUsageReader } from "../group-thread-usage.ts";
import { readMessage, searchMessagesAsync } from "../message-db.ts";
import { threadGoalPage } from "../message-db-goals.ts";
import { cappedMediaRange, MessageMediaLinks, STREAMABLE_MEDIA_MIMES } from "../message-media-links.ts";
import {
  canOpenOutsideWorkspaceMessageFile, listMessageFolder, MESSAGE_FILE_DOWNLOAD_MAX_BYTES, MESSAGE_FILE_MAX_BYTES, messageAttachmentName, messageFileDisposition, messageFileDownloadName, messageFolderEntryName,
  messageImageTargetAt, messageReferencesFile, openMessageFile, openMessageFolderEntry, openOutsideWorkspaceMessageFile, referencedFileName,
} from "../message-file.ts";
import { smallPictures } from "../pictures/small-pictures.ts";
import { smallPictureSide } from "../../shared/small-picture.ts";
import { ownerOrAdmin, resolveRequestAuth, type RequestAuth, type ResolveOptions } from "../request-auth.ts";
import type { queuedSteerSnapshot } from "../steer-queue.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { answerAsleep, backgroundWhileAsleep } from "../cloud-power.ts";
import { heldTail } from "../host/snapshot-tail.ts";
import { createReadAhead } from "../read-ahead.ts";
import type { WorkspaceBackupMaintenance } from "../workspace-backup-maintenance.ts";
import { createJobRoutes, type JobRouteDeps } from "./jobs.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const UPLOADED_NAME = /^[A-Za-z0-9-]+\.[A-Za-z0-9]{1,10}$/;

export type MessagePage = { messages: Array<Message | Record<string, unknown>>; hasMore?: boolean; activeLeafId: string | null };

export interface ThreadRouteDeps {
  store: Pick<Store,
    | "activeLeaf" | "activePath" | "bot" | "botByThread" | "bots" | "groupByThread" | "groupTaskByThread" | "groups" | "messagesFor"
    | "onChange" | "sections" | "tails" | "taskByThread" | "tasks">;
  coordinator: Pick<Coordinator, "job" | "node" | "stopHandoff">;
  recoveryPending?: JobRouteDeps["recoveryPending"];
  workStopRefusal?: JobRouteDeps["workStopRefusal"];
  groupThreadIsWorking(groupId: string, threadId: string): boolean;
  /** What people's lines are called in this conversation (replies.ts PersonName). */
  userName(threadId: string): PersonName;
  sessions: ResolveOptions["sessions"];
  groupUsageReader: Pick<GroupUsageReader, "refresh">;
  hostedWorkspace: boolean;
  sessionCookie: string;
  loopback: { trust: ResolveOptions["loopbackTrust"]; localBrowsers: boolean };
  lendingEnabled(): boolean;
  workspaceAccess(): WorkspaceAccess | null;
  desktopMutationToken(): string | undefined;
  companionMutationToken(): string | undefined;
  cliOwnerToken(): string | undefined;
  defaultPage: number;
  pageSize(raw: string | null): number | null | undefined;
  messagePage(threadId: string, limit: number | undefined): MessagePage;
  messagePageBefore(threadId: string, before: string, limit: number): MessagePage | null;
  messageWindow(threadId: string, messageId: string, limit: number): { messages: Array<Message | Record<string, unknown>>; hasMore: boolean; activeLeafId: string | null } | null;
  publicBotQueuedMessages(): ReturnType<typeof queuedSteerSnapshot>;
  publicGroupState(record: GroupRecord): WireGroup;
  wireBot(bot: BotRecord): WireBot;
  botComputerControlSnapshot(botId: string): ReturnType<ComputerControl["snapshot"]>;
  messageFileRootsForThread(senderId: string, threadId: string): string[];
  viewerFor(auth: RequestAuth): Viewer;
  /** A room's unread mark as this person has read it (a Team Cloud); the room as it is anywhere else. */
  groupFor?(auth: RequestAuth, group: WireGroup): WireGroup;
  /** A Team Cloud: judges this person's marks on everything they see, a conversation at a time (host/room-reads.ts). */
  marksOf?(auth: RequestAuth, sees: VisibleSet): Iterable<unknown>;
  /** What a request holds up while it is answered, and a page only waiting does not. */
  maintenance: Pick<WorkspaceBackupMaintenance, "active" | "aside">;
  /** The bots in this person's own order (a Team Cloud's User); the team's order anywhere else. */
  botOrderFor?(auth: RequestAuth, bots: readonly BotRecord[]): readonly BotRecord[];
  visibleTo(viewer: Viewer): VisibleSet;
  subjectVisible(subject: PathSubject, visible: VisibleSet): boolean;
  /** Whether a Team Cloud's page may ask for each bot on the person's own chat (`?own=1`). */
  opensOwnChats?(): boolean;
  /** A Team Cloud: gives a member their own MausBot once, before their first list of bots. */
  memberDefaultBot?(email: string): unknown;
  /** `?threads=page` and `?runs=active`: what keeps an idle conversation of this bot in the first page, beyond what each one says of itself. */
  threadGuards?(botId: string): ThreadListGuards;
  /** The live events stream's cursor now: a stream opened with it as `since` carries every frame after this moment. */
  streamCursor?(): string;
  /** Who uploaded each file: only its uploader discards it, and only while nothing uses it. */
  uploads: { note(auth: RequestAuth, name: string): void; owns(auth: RequestAuth, name: string): boolean };
  attachmentInUse(name: string): boolean;
  /** The stored files a Settings clear must leave (pictures, banner, routine and calendar-call files), null until those load; absent on a Team Cloud, which has no clear. */
  keptAttachments?(): ReadonlySet<string> | null;
  /** Directories a self-hosted owner still cannot open via single outside-workspace file links (app data dir, user data). */
  ownerOutsideFileRefuse?: readonly string[];
}

/** The same bot on another of its conversations: what only the selected one carries comes from that conversation. */
function openedOn(bot: WireBot, task: NonNullable<WireBot["tasks"]>[number]): WireBot {
  return { ...bot, threadId: task.threadId, pinnedMessageId: task.pinnedMessageId, rewound: task.rewound, waitingForTeammates: task.waitingForTeammates === true };
}

export function createThreadRoutes(deps: ThreadRouteDeps): RouteHandler {
  const {
    store, userName: userNameFor, sessions, groupUsageReader, lendingEnabled,
    hostedWorkspace: HOSTED_WORKSPACE, sessionCookie: SESSION_COOKIE, loopback: LOOPBACK, defaultPage: DEFAULT_PAGE,
    pageSize, messagePage, messagePageBefore, messageWindow, publicBotQueuedMessages, publicGroupState, wireBot,
    botComputerControlSnapshot, messageFileRootsForThread, viewerFor, visibleTo, subjectVisible,
  } = deps;
  const mediaLinks = new MessageMediaLinks(), readAhead = createReadAhead();
  const snapshotPage = (threadId: string, limit: number | undefined, tail: number | undefined, cursor: string | undefined) =>
    tail !== undefined && limit !== undefined && tail < limit ? heldTail((size) => messagePage(threadId, size), tail, limit, cursor, { tails: store.tails, threadId }) : messagePage(threadId, limit);
  // tasks stays explicit: clients expect [] where wireBot() would omit the key.
  const shownBot = (bot: BotRecord, visible: VisibleSet, limit: number | undefined, tail?: number, onOwnChat = false) => {
    // Narrowed first: on a Team Cloud the selected conversation may be someone else's, and its words never go out.
    const narrowed = narrowedBot(wireBot(bot), visible);
    const own = onOwnChat ? ownChatIn(narrowed.tasks) : undefined;
    const shown = own && own.threadId !== narrowed.threadId ? openedOn(narrowed, own) : narrowed;
    const threadId = shown.threadId;
    if (typeof threadId !== "string") return { ...shown, messages: [], hasMore: false, activeLeafId: null };
    const cursor = shown.tasks?.find((task) => task.threadId === threadId)?.lastReadMessageId;
    return { ...shown, ...snapshotPage(threadId, limit, tail, cursor) };
  };
  const jobs = createJobRoutes({ store, recoveryPending: deps.recoveryPending, coordinator: deps.coordinator, groupThreadIsWorking: deps.groupThreadIsWorking, viewerFor, visibleTo, sessions, ...(deps.workStopRefusal ? { workStopRefusal: deps.workStopRefusal } : {}) });
  const handle = async ({ req, res, url, path, method, auth, json, readBody }: RouteContext): Promise<unknown> => {
    let m: RegExpMatchArray | null = null;
    const member = auth.kind === "session" && auth.session.membershipAuthority === "team" ? auth.session.email : undefined;
    if (member && method === "GET" && path === "/api/bots") deps.memberDefaultBot?.(member);
    let visible = visibleTo(viewerFor(auth));
    const workspaceAccess = deps.workspaceAccess();
    const desktopMutationToken = deps.desktopMutationToken();
    const companionMutationToken = deps.companionMutationToken();
    const cliOwnerToken = deps.cliOwnerToken();
    /** Asked again after a wait: a sign-out or a lost membership in between must not be answered with what it hid. */
    const signedOut = async (): Promise<{ status: number; body: object } | null> => {
      if (auth.kind !== "session") return null;
      if (HOSTED_WORKSPACE) {
        const failure = workspaceAccess ? await workspaceAccess.authorize(req, auth) : { status: 503, error: "Workspace sign-in is unavailable." };
        if (failure) return { status: failure.status, body: { error: failure.error } };
      }
      return sessions.isLive(auth.session.id) ? null : { status: 401, body: userError("serverError.auth.sessionRevoked") };
    };
    /** Who asks, as this request would be judged were it new. */
    const authNow = () => resolveRequestAuth(req, {
      sessions, cookieName: SESSION_COOKIE, streamPath: "/api/events", url,
      loopbackMutationToken: desktopMutationToken, companionMutationToken,
      features: { sharedComputers: lendingEnabled() }, loopbackTrust: LOOPBACK.trust, cliOwnerToken, trustLocalBrowser: LOOPBACK.localBrowsers,
    });
    if (method === "GET" && path === "/api/bots") {
      if (backgroundWhileAsleep(path, req.headers)) return answerAsleep(res, json);
      try { groupUsageReader.refresh(); } catch { }
      const limit = pageSize(url.searchParams.get("messages"));
      if (limit === null) return json(res, 400, { error: "messages must be a non-negative whole number" });
      const tail = pageSize(url.searchParams.get("tail"));
      if (tail === null) return json(res, 400, { error: "tail must be a non-negative whole number" });
      const open = new Set(url.searchParams.get("open")?.split(",") ?? []);
      const roomTail = url.searchParams.get("rooms") === "tail" ? tail : undefined;
      const pageThreads = asksForThreadPages(url), activeRuns = asksForActiveRuns(url);
      const onOwnChat = () => url.searchParams.get("own") === "1" && visible.filtersThreads && deps.opensOwnChats?.() === true;
      const botShown = (bot: BotRecord) => shownBot(bot, visible, limit, open.has(bot.id) ? undefined : tail, onOwnChat());
      const roomShown = (room: GroupRecord) => {
        const group = publicGroupState(room), shown = deps.groupFor?.(auth, group) ?? group;
        return { ...shown, ...snapshotPage(room.threadId, limit, open.has(room.id) ? undefined : roomTail, shown.lastReadMessageId) };
      };
      if (deps.marksOf) {
        const marks = deps.marksOf(auth, visible), bots = store.bots.filter((bot) => visible.bot(bot.id)), rooms = store.groups.filter((room) => visible.group(room.id));
        await deps.maintenance.aside(() => readAhead(function* () {
          yield* marks;
          for (const bot of bots) yield botShown(bot);
          for (const room of rooms) yield roomShown(room);
        }(), () => res.destroyed || deps.maintenance.active));
        if (res.destroyed) return;
        // Access may have been changed or revoked meanwhile: the page is made for who they are now.
        const current = authNow();
        if (!current.auth) return json(res, current.status, { error: current.error, ...userErrorFields(current), ...(current.code ? { code: current.code } : {}) });
        visible = visibleTo(viewerFor(current.auth));
      }
      const shownBots = (deps.botOrderFor?.(auth, store.bots) ?? store.bots).filter((bot) => visible.bot(bot.id));
      const home = onOwnChat() && member ? shownBots.find((bot) => defaultBotPerson(bot) === member.trim().toLowerCase())?.id : undefined;
      const queued = publicBotQueuedMessages();
      const cursor = deps.streamCursor?.();
      if (cursor && (auth.kind === "session" || auth.desktopViewer)) {
        offerWarmSnapshot(res, req.headers[WARM_HEADER], auth.kind === "session" ? "session:" + auth.session.id : "desktop");
      }
      return json(res, 200, {
        ...(cursor === undefined ? {} : { cursor }), ...(home ? { home } : {}),
        bots: shownBots.map((bot) => {
          const shown = botShown(bot);
          if (!(pageThreads || activeRuns) || !shown.tasks) return shown;
          const options = { keep: [shown.threadId, shown.mainThreadId], guards: deps.threadGuards?.(bot.id) };
          return { ...shown, ...(pageThreads ? pageBotTasks(shown.tasks, options) : withoutFinishedRuns(shown.tasks, options)) };
        }),
        botQueuedMessages: visible.everything ? queued : Object.fromEntries(Object.entries(queued).filter(([threadId]) => visible.thread(threadId))),
        sections: visible.sections(store.sections),
        departmentMeta: visible.everything || !visible.member ? readDepartmentMeta() : readDepartmentMeta(visible.sections(store.sections)),
        groups: store.groups.filter((g) => visible.group(g.id)).map((g) => {
          const room = roomShown(g);
          return visible.everything || !visible.member ? room : memberGroup(room);
        }),
        computerControl: Object.fromEntries(
          shownBots.map((bot) => {
            const snapshot = botComputerControlSnapshot(bot.id);
            // A plea from someone else's private chat (a Team Cloud) names its site and reason: held is all that is shared.
            if (snapshot.help && visible.hides(snapshot.help.threadId)) return [bot.id, { held: snapshot.held, helpReason: null }];
            return [bot.id, { held: snapshot.held, helpReason: snapshot.helpReason, ...(snapshot.help ? { help: snapshot.help } : {}) }];
          }),
        ),
        together: { newBot: true },
      } satisfies BotsResponse<MessagePage["messages"][number]>);
    }

    m = path.match(/^\/api\/bots\/([\w-]+)$/);
    if (m && method === "GET") {
      const bot = store.bot(m[1]);
      if (!bot || !visible.bot(bot.id)) return json(res, 404, { error: NO_SUCH_BOT });
      const limit = pageSize(url.searchParams.get("messages"));
      if (limit === null) return json(res, 400, { error: "messages must be a non-negative whole number" });
      return json(res, 200, { bot: shownBot(bot, visible, limit) });
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/goals$/);
    if (m && method === "GET") {
      const threadId = m[1]!;
      res.setHeader("cache-control", "private, no-store");
      if (!visible.thread(threadId) || (!store.botByThread(threadId) && !store.groupByThread(threadId))) {
        return json(res, 404, { error: "no such conversation" });
      }
      if (backgroundWhileAsleep(path, req.headers)) return answerAsleep(res, json);
      const limit = pageSize(url.searchParams.get("limit"));
      if (limit === null || limit === 0) return json(res, 400, { error: "limit must be a positive whole number" });
      const page = threadGoalPage(threadId, limit ?? DEFAULT_PAGE, url.searchParams.get("before"));
      return page ? json(res, 200, page) : json(res, 404, { error: "no such goal" });
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/messages$/);
    if (m && method === "GET") {
      const threadId = m[1];
      if (!store.botByThread(threadId) && !store.groupByThread(threadId)) {
        return json(res, 404, { error: "no such conversation" });
      }
      const limit = pageSize(url.searchParams.get("limit"));
      if (limit === null) return json(res, 400, { error: "limit must be a non-negative whole number" });
      const before = url.searchParams.get("before");
      const around = url.searchParams.get("around");
      if (before && around) return json(res, 400, { error: "before and around cannot be combined" });
      if (around) {
        const window = messageWindow(threadId, around, limit ?? DEFAULT_PAGE);
        if (!window) return json(res, 404, { error: "no such message" });
        return json(res, 200, window);
      }
      // An unknown cursor must not answer with the newest page: the client would paginate in a circle.
      if (before) {
        const page = messagePageBefore(threadId, before, limit ?? DEFAULT_PAGE);
        return page ? json(res, 200, page) : json(res, 404, { error: "no such message" });
      }
      return json(res, 200, messagePage(threadId, limit ?? DEFAULT_PAGE));
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/image$/);
    if (m && method === "GET") {
      if (!store.botByThread(m[1]) && !store.groupByThread(m[1])) {
        return json(res, 404, { error: "no such conversation" });
      }
      const message = readMessage(m[1], m[2]);
      if (!message?.png) return json(res, 404, { error: "no image on that message" });
      const png = message.png, stored = () => Buffer.from(png, "base64");
      const side = smallPictureSide(url.searchParams.get("side"));
      const small = side && await smallPictures.of(Buffer.byteLength(png, "base64"), async () => stored(), side);
      const refused = side && await signedOut();
      if (refused) return json(res, refused.status, refused.body);
      if (side && !visibleTo(viewerFor(auth)).thread(m[1]!)) return json(res, 404, { error: "no such conversation" });
      if (side && readMessage(m[1]!, m[2]!)?.png !== png) return json(res, 404, { error: "no image on that message" });
      const bytes = small || stored();
      res.writeHead(200, {
        "content-type": small ? "image/jpeg" : message.mime ?? "image/png",
        "content-length": String(bytes.byteLength),
        "cache-control": "private, no-store",
      });
      return res.end(bytes);
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/tool$/);
    if (m && method === "GET") {
      if (!store.botByThread(m[1]) && !store.groupByThread(m[1])) return json(res, 404, userError("serverError.chat.missingConversation"));
      const message = readMessage(m[1], m[2]);
      if (message?.tool?.output === undefined) return json(res, 404, { error: "no tool output on that message" });
      return json(res, 200, { output: message.tool.output });
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/subagent$/);
    if (m && method === "GET") {
      if (!visible.thread(m[1]!) || (!store.botByThread(m[1]!) && !store.groupByThread(m[1]!))) {
        return json(res, 404, userError("serverError.chat.missingConversation"));
      }
      const message = readMessage(m[1]!, m[2]!);
      if (message?.kind !== "subagent" || !message.subagent) return json(res, 404, { error: "no subagent record on that message" });
      return json(res, 200, {
        entries: message.subagent.entries,
        ...(message.subagent.omittedEntries !== undefined ? { omittedEntries: message.subagent.omittedEntries } : {}),
      });
    }

    // Only a file this exact stored message grants; deliberately not a general path reader.
    m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/file$/);
    const streamsMessageImage = Boolean(
      m && method === "GET" && url.searchParams.get("preview") === "1",
    );
    // A <video> element can only GET, so a POST first trades its body for a link id.
    const mediaId = m && method === "GET" && !streamsMessageImage ? url.searchParams.get("media") : null;
    if (m && (method === "POST" || streamsMessageImage || mediaId)) {
      if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const threadId = m[1]!;
      const directBot = store.botByThread(threadId);
      const group = directBot ? undefined : store.groupByThread(threadId);
      if (!directBot && !group) return json(res, 404, { error: "no such conversation" });

      const message = readMessage(threadId, m[2]!);
      if (!message) return json(res, 404, { error: "no such message" });
      if (!visible.thread(threadId)) return json(res, 404, { error: "no such conversation" });
      // A non-text card (a hand-off result is an activity message) shares only what it explicitly attaches.
      const attachmentsOnly = message.kind !== "text";
      if ((attachmentsOnly && !message.attachments?.length) || (!message.text && !message.attachments?.length)) {
        return json(res, 403, { error: "that message does not share this file" });
      }
      const messageText = message.text ?? "";
      // Only this viewer's link for this message; every check below runs again on what it stands for.
      const mediaGrant = mediaId ? mediaLinks.use(mediaId, threadId, message.id, auth) : null;
      if (mediaId && !mediaGrant) return json(res, 404, { ...userError("serverError.attachment.mediaExpired"), code: "media_link_expired" });
      const body = method === "POST" ? await readBody(req) : null;
      // Access may have been revoked while the body was in flight; ask again before any file is opened.
      if (body && !visibleTo(viewerFor(auth)).thread(threadId)) return json(res, 404, { error: "no such conversation" });
      const asksMediaLink = body?.media === true;
      const rawReference = streamsMessageImage ? url.searchParams.get("ref") : null;
      if (streamsMessageImage && (!rawReference || !/^\d+$/.test(rawReference))) {
        return json(res, 400, { error: "ref must identify a rendered image" });
      }
      const href = mediaGrant
        ? mediaGrant.path
        : method === "POST"
          ? (typeof body.path === "string" ? body.path : "")
          : messageImageTargetAt(messageText, Number(rawReference));
      if (!href) return json(res, 400, { error: "path is required" });

      let roots: string[];
      let downloadName: string | undefined;
      const botAttachment = message.role === "bot"
        ? message.attachments?.find((attachment) => attachment.path === href)
        : undefined;
      if (attachmentsOnly && !botAttachment) {
        return json(res, 403, { error: "that message does not share this file" });
      }
      if (message.role === "user") {
        downloadName = messageAttachmentName(messageText, href) ?? undefined;
        if (!downloadName) {
          return json(res, 403, { error: "that message does not share this file" });
        }
        roots = [ATTACHMENTS_DIR];
      } else if (botAttachment) {
        downloadName = botAttachment.kind === "file" ? botAttachment.name : undefined;
        roots = [ATTACHMENTS_DIR];
      } else {
        if (!messageReferencesFile(messageText, href)) {
          return json(res, 403, { error: "that bot message does not link to this file" });
        }
        const senderId = directBot?.id ?? message.from?.botId;
        // Membership is not consulted: removing a bot must not break files it already shared.
        if (!senderId) {
          return json(res, 403, { error: "the file's bot author could not be verified" });
        }
        const runThread = message.automation?.executionThreadId;
        const fromRun = runThread && store.botByThread(runThread)?.id === senderId ? messageFileRootsForThread(senderId, runThread) : [];
        roots = [...new Set([...messageFileRootsForThread(senderId, threadId), ...fromRun])];
      }

      const folderEntry = mediaGrant
        ? mediaGrant.entry
        : method === "POST" && body.entry !== undefined
          ? messageFolderEntryName(body.entry)
          : undefined;
      if (folderEntry === null) return json(res, 400, { error: "entry must be one file name" });
      // An inline image is read whole by the browser; a saved file is streamed below, so it may be larger.
      const maxBytes = streamsMessageImage ? MESSAGE_FILE_MAX_BYTES : MESSAGE_FILE_DOWNLOAD_MAX_BYTES;
      const ownerCanOpenOutside = Boolean(deps.ownerOutsideFileRefuse) && !HOSTED_WORKSPACE && ownerOrAdmin(auth) && method === "POST" && message.role === "bot" && !botAttachment && !folderEntry && !asksMediaLink;
      let file: Awaited<ReturnType<typeof openMessageFile>> | undefined;
      try {
        try {
          // What the person sent, even when a bot has since saved over the stored file.
          const kept = message.role === "user" && !folderEntry ? keptOriginal(href, ATTACHMENTS_DIR) : null;
          file = folderEntry
            ? await openMessageFolderEntry(href, folderEntry, roots, maxBytes)
            : kept ? await openMessageFile(kept, [KEPT_ORIGINALS_DIR], maxBytes) : await openMessageFile(href, roots, maxBytes);
          // Says the bytes are exactly what the person sent, so a comparison may call them that.
          if (kept) res.setHeader("x-openmausbot-kept-original", "1");
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          const status = (error as { status?: unknown } | null)?.status;
          const name = message.role === "bot" && !botAttachment && !folderEntry && (code === "outside_workspace" || status === 404)
            ? referencedFileName(href)
            : null;
          const history = name ? store.messagesFor(threadId) : undefined;
          const linkedMessage = message.parentId === undefined
            ? history?.find((candidate) => candidate.id === message.id) ?? message
            : message;
          const copy = name && history ? deliveredCopy(history, linkedMessage, name, href) : null;
          if (copy) {
            file = await openMessageFile(copy.path, [ATTACHMENTS_DIR], maxBytes);
            downloadName = copy.name;
          } else if (code === "outside_workspace" && ownerCanOpenOutside) {
            if (body?.allowOutsideWorkspace === true && body?.listFolder !== true) {
              file = await openOutsideWorkspaceMessageFile(href, deps.ownerOutsideFileRefuse!, maxBytes);
            } else if (await canOpenOutsideWorkspaceMessageFile(href, deps.ownerOutsideFileRefuse!)) {
              return json(res, 403, { error: error instanceof Error ? error.message : "the linked file is outside this conversation's workspace", code: "outside_workspace", canOpenOutside: true });
            } else {
              throw error;
            }
          } else {
            // Only a client that asks for listings gets one; older clients keep the 400.
            if (body?.listFolder !== true || folderEntry || code !== "directory") throw error;
            const listing = await listMessageFolder(href, roots);
            res.setHeader("x-openmausbot-folder", "1");
            res.setHeader("cache-control", "private, no-store");
            return json(res, 200, listing);
          }
        }
        if (!file || res.destroyed) return;
        if ((streamsMessageImage || botAttachment?.kind === "image") && !file.mime.startsWith("image/")) {
          return json(res, 415, { error: "only images can be previewed here" });
        }
        if ((asksMediaLink || mediaGrant) && !STREAMABLE_MEDIA_MIMES.has(file.mime)) {
          return json(res, 415, userError("serverError.attachment.mediaUnsupported"));
        }
        if (mediaGrant && (mediaGrant.canonicalPath !== file.path || mediaGrant.mime !== file.mime)) {
          return json(res, 415, userError("serverError.attachment.mediaChanged"));
        }
        if (asksMediaLink) {
          const id = mediaLinks.issue({ threadId, messageId: message.id, path: href, canonicalPath: file.path, mime: file.mime, ...(folderEntry ? { entry: folderEntry } : {}) }, auth);
          res.setHeader("x-openmausbot-media", "1");
          res.setHeader("cache-control", "private, no-store");
          return json(res, 200, { url: `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(message.id)}/file?media=${id}`, mime: file.mime, bytes: file.bytes });
        }
        const inline = streamsMessageImage || Boolean(mediaGrant);
        const rawRange = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
        // Without a Range header (Save As) the whole file streams; a player's range never ties up more than one chunk.
        const range = mediaGrant ? cappedMediaRange(parseAudioRange(rawRange, file.bytes)) : { kind: "none" as const };
        if (range.kind === "unsatisfiable") {
          res.writeHead(416, { "content-range": `bytes */${file.bytes}`, "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
          return res.end();
        }
        const side = smallPictureSide(streamsMessageImage ? url.searchParams.get("side") : body?.side);
        const { handle, bytes: size } = file;
        const small = side && file.mime.startsWith("image/") && file.bytes <= MESSAGE_FILE_MAX_BYTES ? await smallPictures.of(file.bytes, () => readWhole(handle.createReadStream({ start: 0, end: size - 1, autoClose: false })), side) : null;
        const refused = side && await signedOut();
        if (refused) return json(res, refused.status, refused.body);
        if (side && !visibleTo(viewerFor(auth)).thread(threadId)) return json(res, 404, { error: "no such conversation" });
        if (side && !readMessage(threadId, message.id)) return json(res, 404, { error: "no such message" });
        if (small) res.removeHeader("x-openmausbot-kept-original");
        const [start, end] = range.kind === "range" ? [range.start, range.end] : [0, (small?.length ?? file.bytes) - 1];
        res.writeHead(range.kind === "range" ? 206 : 200, {
          "content-type": small ? "image/jpeg" : file.mime,
          "content-length": String(end - start + 1),
          ...(range.kind === "range" ? { "content-range": `bytes ${start}-${end}/${file.bytes}` } : {}),
          ...(mediaGrant ? { "accept-ranges": "bytes" } : {}),
          "content-disposition": mediaGrant
            ? messageFileDisposition(messageFileDownloadName(downloadName, file.name), "inline")
            : inline ? "inline" : messageFileDisposition(messageFileDownloadName(downloadName, file.name)),
          "cache-control": "private, no-store",
          "cdn-cache-control": "no-store",
          "cloudflare-cdn-cache-control": "no-store",
          pragma: "no-cache",
          vary: "Authorization",
          "x-content-type-options": "nosniff",
          ...(inline
            ? {
                "cross-origin-resource-policy": "same-origin",
                "referrer-policy": "no-referrer",
              }
            : {}),
        });
        if (small || file.bytes === 0) return res.end(small ?? undefined);
        try {
          await pipeline(file.handle.createReadStream({ start, end, autoClose: true }), res);
        } catch {
          res.destroy();
        }
      } finally {
        await file?.handle.close();
      }
      return;
    }

    // Raw bytes, not base64 JSON; retrying a UUID uploadId returns the same committed path.
    if (method === "POST" && path === "/api/attachments") {
      let uploadId: string | undefined;
      try {
        uploadId = validateAttachmentUploadId(url.searchParams.get("uploadId") ?? undefined);
      } catch (error) {
        req.resume();
        throw error;
      }
      const rawType = Array.isArray(req.headers["content-type"]) ? req.headers["content-type"][0] : req.headers["content-type"];
      const mime = rawType?.split(";")[0]?.trim().toLowerCase();
      if (!mime || !extensionForMime(mime)) {
        return json(res, 400, { error: "content-type must be an image type" });
      }
      const rawLength = Array.isArray(req.headers["content-length"])
        ? req.headers["content-length"][0]
        : req.headers["content-length"];
      const declaredLength = rawLength === undefined ? undefined : Number(rawLength);
      if (declaredLength !== undefined && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) {
        req.resume();
        return json(res, 400, { error: "content-length must be a non-negative integer" });
      }
      if (declaredLength !== undefined && declaredLength > IMAGE_MAX_BYTES) {
        req.resume();
        return json(res, 413, { error: `image exceeds ${IMAGE_MAX_BYTES} bytes` });
      }
      const saved = await new Promise<SavedAttachment>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let settled = false;
        const fail = (status: number, msg: string) => {
          if (settled) return;
          settled = true;
          reject(Object.assign(new Error(msg), { status }));
        };
        req.on("data", (chunk: Buffer) => {
          if (settled) return;
          received += chunk.byteLength;
          if (received > IMAGE_MAX_BYTES) return fail(413, `image exceeds ${IMAGE_MAX_BYTES} bytes`);
          chunks.push(chunk);
        });
        req.on("end", async () => {
          if (settled) return;
          settled = true;
          try {
            resolve(await saveImageUpload(Buffer.concat(chunks), mime, uploadId));
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
        req.on("error", (e) => fail(400, e instanceof Error ? e.message : String(e)));
      });
      deps.uploads.note(auth, basename(saved.path));
      return json(res, 201, saved);
    }

    // Raw bytes; a UUID uploadId is stable across retries, and the quota rejects rather than delete files old prompts reference.
    if (method === "POST" && path === "/api/files") {
      let uploadId: string | undefined;
      try {
        uploadId = validateAttachmentUploadId(url.searchParams.get("uploadId") ?? undefined);
      } catch (error) {
        req.resume();
        throw error;
      }
      const name = url.searchParams.get("name");
      if (!name) {
        req.resume();
        return json(res, 400, { error: "name is required" });
      }
      const rawType = Array.isArray(req.headers["content-type"])
        ? req.headers["content-type"][0]
        : req.headers["content-type"];
      const rawLength = Array.isArray(req.headers["content-length"])
        ? req.headers["content-length"][0]
        : req.headers["content-length"];
      const declaredLength = rawLength === undefined ? undefined : Number(rawLength);
      if (declaredLength !== undefined && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) {
        req.resume();
        return json(res, 400, { error: "content-length must be a non-negative integer" });
      }
      if (declaredLength !== undefined && declaredLength > FILE_MAX_BYTES) {
        req.resume();
        return json(res, 413, { error: `file exceeds ${FILE_MAX_BYTES} bytes` });
      }
      try {
        // Returning must not destroy the socket: the caller still sends the 4xx when the byte count crosses the limit.
        const chunks = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;
        const saved = rawType?.split(";")[0]!.trim().toLowerCase() === XMIND_MIME
          ? await saveXmindUpload(chunks, name, { uploadId })
          : await saveFile(chunks, name, rawType ?? "", { uploadId, expectedBytes: declaredLength, keepOriginal: true });
        deps.uploads.note(auth, basename(saved.path));
        return json(res, 201, saved);
      } catch (error) {
        req.resume();
        throw error;
      }
    }

    // Not under /api/attachments/: that GET is open to clients. This path keeps the default admin scope.
    if (path === "/api/attachment-storage" && deps.keptAttachments) {
      if (method === "GET") return json(res, 200, attachmentStorageUsage());
      if (method === "POST") {
        // Until routines load their files are unknown, and a clear could take them.
        const kept = deps.keptAttachments();
        if (!kept) return json(res, 503, { error: "Routines are still loading. Try again in a moment." });
        return json(res, 200, { ...clearAttachments(kept), ...attachmentStorageUsage() });
      }
    }

    // Name-locked to the attachments dir: readAttachment refuses anything but a bare generated filename.
    m = path.match(/^\/api\/attachments\/([\w.-]+)$/);
    if (m && method === "DELETE") {
      const name = m[1]!;
      if (!UPLOADED_NAME.test(name) || !deps.uploads.owns(auth, name)) return json(res, 404, { error: "no such attachment" });
      if (deps.attachmentInUse(name)) return json(res, 409, { ...userError("serverError.attachment.alreadyInMessage") });
      deleteAttachment(join(ATTACHMENTS_DIR, name));
      return json(res, 200, { ok: true });
    }
    if (m && method === "GET") {
      const attachment = openAttachment(m[1]!);
      if (!attachment) return json(res, 404, { error: "no such attachment" });
      const size = attachment.size;
      // Visibility is decided per request, so the browser must never reuse one member's copy for another identity.
      const headers = {
        "content-type": attachment.mime,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      };
      const side = smallPictureSide(url.searchParams.get("side"));
      const name = m[1]!;
      if (side && attachment.mime.startsWith("image/")) {
        const small = await smallPictures.of(size, () => readWhole(attachment.stream(0, size - 1)), side);
        const refused = await signedOut();
        if (refused) return json(res, refused.status, refused.body);
        if (!attachmentExists(name) || !subjectVisible({ kind: "attachment", name }, visibleTo(viewerFor(auth)))) return json(res, 404, { error: "no such attachment" });
        if (small) {
          res.writeHead(200, { ...headers, "content-type": "image/jpeg", "content-length": String(small.length) });
          return res.end(small);
        }
      }
      if (attachment.mime.startsWith("audio/")) {
        const rawRange = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
        const range = parseAudioRange(rawRange, size);
        if (range.kind === "unsatisfiable") {
          res.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
          return res.end();
        }
        if (range.kind === "range") {
          res.writeHead(206, {
            ...headers,
            "content-length": String(range.end - range.start + 1),
            "content-range": `bytes ${range.start}-${range.end}/${size}`,
          });
          // A ranged read streams too: only that slice is read from disk.
          await pipeline(attachment.stream(range.start, range.end), res).catch(() => {});
          return;
        }
      }
      res.writeHead(200, { ...headers, "content-length": String(size) });
      await pipeline(attachment.stream(), res).catch(() => {});
      return;
    }

    if (method === "GET" && path === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit ? Math.min(Math.max(Number(rawLimit) || 0, 1), 100) : 40;
      const threadId = url.searchParams.get("threadId")?.trim() || undefined;
      if (threadId && ((!store.botByThread(threadId) && !store.groupByThread(threadId)) || !visible.thread(threadId))) {
        return json(res, 404, { error: "no such conversation" });
      }
      const activePaths = new Map<string, Set<string>>();
      const onActivePath = (threadId: string, messageId: string) => {
        let ids = activePaths.get(threadId);
        if (!ids) activePaths.set(threadId, (ids = new Set(store.activePath(threadId).map((m) => m.id))));
        return ids.has(messageId);
      };
      const found = await searchMessagesAsync(q, visible.everything ? limit : Math.min(limit * 10, 1_000), threadId);
      // A scan may outlive a revocation or audience edit: authorize again after the await.
      if (HOSTED_WORKSPACE && auth.kind === "session") {
        const failure = workspaceAccess ? await workspaceAccess.authorize(req, auth)
          : { status: 503, error: "Workspace sign-in is unavailable." };
        if (failure) return json(res, failure.status, { error: failure.error });
      }
      const current = authNow();
      if (!current.auth) return json(res, current.status, { error: current.error });
      const currentVisible = visibleTo(viewerFor(current.auth));
      if (threadId && !currentVisible.thread(threadId)) return json(res, 404, { error: "no such conversation" });
      const promptHit = (hit: (typeof found)[number]) => {
        const line = hit.role === "user" && currentVisible.filtersThreads && deps.opensOwnChats?.() && store.groupByThread(hit.threadId) ? readMessage(hit.threadId, hit.messageId) : null;
        return line !== null && serverPrompt(line);
      };
      const hits = found
        .filter((hit) => currentVisible.thread(hit.threadId) && !promptHit(hit))
        .slice(0, limit)
        .map((hit) => {
          const bot = store.botByThread(hit.threadId);
          const group = bot ? undefined : store.groupByThread(hit.threadId);
          if (!bot && !group) return null;
          const active = onActivePath(hit.threadId, hit.messageId);
          if (bot) {
            const task = store.taskByThread(bot.id, hit.threadId);
            return { ...hit, botId: bot.id, name: bot.name, task: task?.title, onActivePath: active };
          }
          if (group) {
            const task = store.groupTaskByThread(group.id, hit.threadId);
            return { ...hit, groupId: group.id, name: group.name, task: task?.title, onActivePath: active };
          }
          return null;
        })
        .filter((hit): hit is NonNullable<typeof hit> => hit !== null);
      return json(res, 200, { hits } satisfies SearchResponse);
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/export$/);
    if (m && method === "GET") {
      const threadId = m[1];
      const bot = store.botByThread(threadId);
      const group = bot ? undefined : store.groupByThread(threadId);
      if (!bot && !group) return json(res, 404, { error: "no such conversation" });
      const format = url.searchParams.get("format") ?? "markdown";
      if (format !== "markdown" && format !== "json") {
        return json(res, 400, { error: "format must be markdown or json" });
      }
      const title = bot
        ? (store.taskByThread(bot.id, threadId)?.title || bot.name)
        : (store.groupTaskByThread(group!.id, threadId)?.title || group!.name);
      const filename = (title.replace(/[^\w\- ]+/g, "").trim() || "conversation").slice(0, 60);
      const messages = store.activePath(threadId);
      if (format === "json") {
        const slim = messages.map(({ png: _png, mime: _mime, wordsFrom: _wordsFrom, ...rest }) => rest);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-disposition": `attachment; filename="${filename}.json"`,
        });
        return res.end(JSON.stringify({ name: title, threadId, messages: slim }, null, 2));
      }
      const userName = userNameFor(threadId);
      const lines: string[] = [`# ${title}`, ""];
      for (const msg of messages) {
        const sentBy = speakerOf(userName, msg);
        const who = msg.role === "user"
          ? msg.via === "api" ? `${sentBy} (via the local API)` : sentBy
          : (msg.from?.name ?? bot?.name ?? "Bot");
        if ((msg.kind === "text" || msg.kind === "widget" || msg.kind === "app") && msg.text) lines.push(`**${who}:**`, "", closeUnfinishedCodeFence(msg.text), "");
        else if (msg.kind === "activity" && msg.tool) lines.push(`> ${msg.tool.name}`, "");
        else if (msg.kind === "screen") lines.push("> [screen capture]", "");
        else if (msg.kind === "options" && msg.card) {
          lines.push(`> ${msg.card.title}${msg.card.answered ? ` — answered: ${msg.card.answered}` : ""}`, "");
        }
      }
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}.md"`,
      });
      return res.end(lines.join("\n"));
    }
    return PASS;
  };
  return async (ctx) => (await jobs(ctx) !== PASS || await handle(ctx) !== PASS ? undefined : PASS);
}
