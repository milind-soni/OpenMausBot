import { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { Maximize2, X } from "lucide-react";
import type { Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { AppDocument, AppPayload } from "../../../shared/app";
import { appBlockedLine, appLiveHeldLine } from "./app-blocked";
import { APP_FRAME_LIMITS } from "../../../shared/app-frame/bridge";
import { AppDocumentError, fetchAppDocument, type AppFetchFailure } from "./app-api";
import { APP_POOL_LIMITS, fitAppPool, useAppPoolSlot, type AppPool } from "./app-pool";
import { AppDone, AppHeader, AppInfo, AppOpenButton, AppPlaceholder, AppStrip, APP_SURFACE, PageCardFooter } from "./AppChrome";
import { AppFrame, type AppFrameHandle, type AppFrameProblem } from "./AppFrame";
import { afterLoadDrawn, FIT_FRAME, fitOpenClass, FitSkeleton, useFitGutter, useHoldReadingPlace, useRowWidth } from "./FitPage";
import { currentFitLook, fitHeightKey, fitHeights } from "./fit-heights";
import type { AppSelection } from "./app-frame-host";
import { PageCitationButton } from "../CitationUI";
import { addCitationToDraft, appendComposerDraft } from "@/lib/drafts";
import { returnFocusToComposer } from "../AskCard";
import { useCanWriteIn } from "@/lib/cloud-guest";
import { closePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { useSaveAsApp } from "./SaveAsApp";
import { PAGE_HEIGHT, PAGE_PREVIEW_HEIGHT, PageFullScreen, PageNotes, PagePaneContext, PageToolbar, usePagePin, usePagePoint, usePageSave, usePageShare, usePageVersion } from "./PageTools";

const WIDTH = "max-w-[760px]";
const CARD_WIDTH = "max-w-[560px]";
const CARD_TITLE = "truncate px-5 pt-5 text-[17px] font-semibold leading-6 text-ink";
const CARD_TITLE_HEIGHT = 44;
/** A page in the reply grows to its own height; this only stops one that grows with its frame. */
const FIT_MAX_HEIGHT = 20_000;
/** The height a page in the reply loads at, unseen, when the bot gave none: it is shown once its frame says its own. */
const FIT_START_HEIGHT = 160;
/** How long a loaded page that has not said its size is waited for before it goes in at FIT_START_HEIGHT. */
const FIT_QUIET_MS = 800;
const DOC_REUSE_MS = 60_000;

const heights = new Map<string, number>();
/** Whether a page opens with a heading of its own, as it last said: by message id and version. */
const headings = new Map<string, boolean>();
/** How long a card waits for its page to say, before it shows the preview with the title above it for good. */
const HEADING_WAIT_MS = 1_500;
/** The same once the page has said it is still drawing itself. */
const HEADING_DRAWING_MS = 10_000;
const docs = new Map<string, { doc: AppDocument; at: number }>();

function rememberHeading(key: string, opens: boolean) {
  headings.delete(key);
  headings.set(key, opens);
  while (headings.size > 200) headings.delete(headings.keys().next().value!);
}

export function forgetAppRows(): void {
  heights.clear();
  fitHeights.clear();
  headings.clear();
  docs.clear();
}

function rememberDoc(key: string, doc: AppDocument) {
  docs.set(key, { doc, at: Date.now() });
  while (docs.size > 8) docs.delete(docs.keys().next().value!);
}

function isAppPayload(value: unknown): value is AppPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<AppPayload>;
  return typeof payload.title === "string" && (payload.source === "html" || payload.source === "mcp") && typeof payload.doc === "string";
}

function useAutoMount(botId: string, threadId: string | undefined, messageId: string): boolean {
  return useStoreSelector((state) => {
    const bot = state?.bots?.find((candidate) => candidate.id === botId);
    const messages = bot && (!threadId || bot.threadId === threadId) ? bot.messages : undefined;
    if (!messages) return true;
    const appIds: string[] = [];
    let found = false;
    for (const message of messages) {
      if (message.id === messageId) found = true;
      if (message.kind === "app") appIds.push(message.id);
    }
    // a row the store does not hold (a test page, a row just arrived) is new
    if (!found) return true;
    return appIds.slice(-APP_POOL_LIMITS.autoMountNewest).includes(messageId);
  });
}

export function AppMessage({ botId, botName, threadId, groupId, message, pool, room }: {
  botId: string;
  botName: string;
  threadId?: string;
  groupId?: string;
  message: Message;
  pool?: AppPool;
  /** Shown in a room: view-only. */
  room?: boolean;
}) {
  const payload = message.app;
  if (!isAppPayload(payload) || !threadId) {
    return message.text
      ? <div className="chat-text w-fit max-w-[min(42rem,78%)] rounded-2xl bg-card px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-ink">{message.text}</div>
      : null;
  }
  return <AppRow botId={botId} botName={botName} threadId={threadId} groupId={groupId} message={message} payload={payload} pool={pool} room={room} />;
}

type Loaded =
  | { key: string; doc: AppDocument; failure?: undefined }
  | { key: string; doc?: undefined; failure: AppFetchFailure };

function AppRow({ botId, botName, threadId, groupId, message, payload, pool, room }: {
  botId: string;
  botName: string;
  threadId: string;
  groupId?: string;
  message: Message;
  payload: AppPayload;
  pool?: AppPool;
  room?: boolean;
}) {
  const dispatch = useStoreDispatch();
  const uid = useId();
  const page = payload.source === "html";
  const version = usePageVersion(payload);
  const rev = page ? version.rev : payload.rev ?? 0;
  const fit = page && payload.fit === true && !room;
  const bordered = payload.border !== false && !fit;
  const docKey = payload.doc ? `${message.id}:${payload.doc}:${rev}` : "";
  const [height, setHeight] = useState(() => heights.get(`${message.id}:${rev}`) ?? heights.get(`${message.id}:${rev - 1}`) ?? payload.height
    ?? (fit ? FIT_START_HEIGHT : page ? PAGE_HEIGHT.start : APP_FRAME_LIMITS.defaultHeight));
  const [infoOpen, setInfoOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [fetching, setFetching] = useState(false);
  const [problem, setProblem] = useState<AppFrameProblem | null>(null);
  // Text the person selected in the page, to cite in the composer as chat text is (pages only in rooms).
  const [selection, setSelection] = useState<AppSelection | null>(null);
  const [heading, setHeading] = useState<{ key: string; opens: boolean | null } | null>(null);
  const yourAccess = useStoreSelector((state) => state?.bots?.find((candidate) => candidate.id === botId)?.yourAccess);
  const canWrite = useCanWriteIn(threadId, yourAccess) !== false;
  const canCite = Boolean(canWrite && (!room || (page && groupId)));
  const frame = useRef<AppFrameHandle | null>(null);
  const wide = useRef<AppFrameHandle | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  // A page is a compact card where it has somewhere to open: the chat's page pane, or over the window in a room.
  const paneSlot = useContext(PagePaneContext);
  const pane = page && !room ? paneSlot : null;
  const compact = !fit && (Boolean(pane) || (page && Boolean(room)));
  const paneOpen = Boolean(pane && fullScreen);
  const row = useRef<HTMLDivElement | null>(null);
  // A page in the reply opens at the height its frame said in this browser for the same page, width, theme and text
  // size (fit-heights.ts), until its frame says it again. Nothing else is trusted for it: the bot's height is only what
  // the unseen frame loads at.
  const sizeKey = `${message.id}:${rev}`;
  const [reportedKey, setReportedKey] = useState(() => (!fit && heights.has(sizeKey) ? sizeKey : null));
  const reported = reportedKey === sizeKey;
  const rowWidth = useRowWidth(row, fit);
  const reserved = fit && !reported && rowWidth !== null && docKey ? fitHeights.get(fitHeightKey(docKey, rowWidth, currentFitLook())) : undefined;
  // A page whose size is known (seen here before, said by its frame, or a new version of a page already in) is shown at
  // once at that size. One whose size nothing knows takes no room until its frame says it, then goes in once at its
  // size, like a new message.
  const sizeKnown = !fit || reported || reserved !== undefined || heights.has(`${message.id}:${rev - 1}`);
  const gutter = useFitGutter(row, fit);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // A page in the reply always draws itself when it comes into view, so it is never an "Open app" hole.
  const auto = (useAutoMount(botId, threadId, message.id) || fit) && !collapsed && Boolean(docKey);
  const evict = useCallback(async () => {
    await frame.current?.teardown();
    frame.current = null;
  }, []);
  const slot = useAppPoolSlot({ key: `${threadId}:${message.id}`, target: row, auto, evict, held: paneOpen, ...(pool ? { pool } : fit ? { pool: fitAppPool } : {}), ...(fit ? { scrollerMarginPx: APP_POOL_LIMITS.fitMarginPx } : {}) });
  const shownHeight = reserved ?? (sizeKnown ? height : 0);
  const wanted = slot.live && docKey ? `${docKey}:${reload}` : "";
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    setFetching(true);
    const reuse = reload === 0 ? docs.get(docKey) : undefined;
    const fetched = reuse && Date.now() - reuse.at < DOC_REUSE_MS
      ? Promise.resolve(reuse.doc)
      : fetchAppDocument(threadId, message.id, controller.signal, page && !version.latest ? rev : undefined).then((doc) => { rememberDoc(docKey, doc); return doc; });
    void fetched.then(
      async (doc) => {
        if (frame.current) await evict();
        if (!controller.signal.aborted && mounted.current) {
          setProblem(null);
          setFetching(false);
          setLoaded({ key: wanted, doc });
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted || !mounted.current) return;
        setFetching(false);
        setLoaded({ key: wanted, failure: error instanceof AppDocumentError ? error.failure : { offline: true } });
      },
    );
    return () => {
      controller.abort();
      setFetching(false);
    };
  }, [wanted, docKey, reload, threadId, message.id, evict, page, version.latest, rev]);

  useEffect(() => {
    if (!slot.live) setLoaded(null);
  }, [slot.live]);

  const onHeight = useCallback((next: number) => {
    heights.set(`${message.id}:${rev}`, next);
    // The frame is as wide as its row: the height holds for this width.
    const width = row.current?.clientWidth;
    if (fit && docKey && width) fitHeights.set(fitHeightKey(docKey, width, currentFitLook()), next);
    if (mounted.current) { setHeight(next); setReportedKey(`${message.id}:${rev}`); }
  }, [message.id, rev, fit, docKey]);
  // A page that never says its size still goes in, at its starting height, once loaded, drawn and quiet for
  // FIT_QUIET_MS: its helper often says the size just after the load, and going in early would show it at the starting
  // height and then move everything below it a second time.
  // Each load counts afresh: a frame that loads again (its page went somewhere) starts the count again.
  const [loadedAt, setLoadedAt] = useState<{ key: string; n: number } | null>(null);
  const onLoaded = useCallback(() => { setLoadedAt((was) => ({ key: sizeKey, n: (was?.n ?? 0) + 1 })); }, [sizeKey]);
  useEffect(() => {
    if (!fit || sizeKnown || loadedAt?.key !== sizeKey) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = afterLoadDrawn(() => {
      timer = setTimeout(() => { if (mounted.current) setReportedKey(sizeKey); }, FIT_QUIET_MS);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [fit, sizeKnown, loadedAt, sizeKey]);
  const arrived = Boolean(wanted) && loaded?.key === wanted;
  const onHeading = useCallback((next: boolean | null) => {
    if (!arrived) return;
    const key = `${message.id}:${rev}`;
    if (next !== null) rememberHeading(key, next);
    // Once the card has an answer, or stopped waiting for one, "still drawing" cannot take the preview away again.
    else if (headings.has(key)) return;
    if (mounted.current) setHeading((was) => (next === null && was?.key === key && was.opens !== null ? was : { key, opens: next }));
  }, [arrived, message.id, rev]);

  const current = slot.live ? loaded?.doc : undefined;
  const pointReady = arrived && current?.rev === rev;
  const point = usePagePoint({
    frame: () => (fullScreen ? wide.current : frame.current)?.iframe, view: fullScreen ? "full" : "inline", frameKey: loaded?.key,
    ready: pointReady,
    // In the pane the message box stays usable, so the page stays open while the person writes about what they picked.
    threadId, appId: message.id, rev, title: payload.title, picked: () => { if (!pane) setFullScreen(false); },
  });
  useEffect(() => {
    if (!paneOpen) return;
    openPage(threadId, { appId: message.id, rev });
    const off = onPageOpened(() => { if (openPageFor(threadId)?.appId !== message.id) setFullScreen(false); });
    return () => { off(); closePage(threadId, message.id); };
  }, [paneOpen, threadId, message.id, rev]);
  const draft = (text: string) => {
    appendComposerDraft(`bot:${botId}:${threadId}`, text);
    if (!pane) { point.stop(); setFullScreen(false); }
    returnFocusToComposer();
  };
  const onDraft = page && !room ? { onDraft: draft } : {};
  const share = usePageShare(threadId, message.id, message.publishedPage);
  const save = usePageSave(threadId, message.id, payload.title);
  const pin = usePagePin({ botId, threadId, messageId: message.id }, payload.title);
  const saveApp = useSaveAsApp({ botId, threadId, messageId: message.id }, room || !page || !payload.doc);
  const tools = { version, point, share, save, room, pin, saveApp, ready: pointReady, fullScreen: { open: fullScreen, pane: Boolean(pane), toggle: () => { point.stop(); setSelection(null); setFullScreen((open) => !open); } } };

  const reloadNow = () => {
    setProblem(null);
    setCollapsed(false);
    setReload((count) => count + 1);
    if (!slot.live) slot.open();
  };

  const { close } = slot;
  const onTeardownRequested = useCallback(() => {
    void evict().then(() => {
      if (!mounted.current) return;
      setCollapsed(true);
      close();
    });
  }, [evict, close]);

  const origin = payload.source === "mcp"
    ? t("app.origin.mcp", { server: payload.mcp?.serverTitle || payload.mcp?.server || payload.title })
    : t("app.origin.page", { bot: botName });
  const serverName = payload.mcp?.serverTitle || payload.mcp?.server;
  const signIn = () => dispatch({ type: "togglePlugins", open: true, surface: "mcp" });

  const strip = (() => {
    if (problem?.kind === "sign-in") return { text: t("app.strip.signIn", { server: serverName || problem.server }), action: { label: t("app.strip.signInAction"), onClick: signIn } };
    if (problem?.kind === "offline") return { text: t("app.strip.offline"), action: { label: t("app.strip.retry"), onClick: reloadNow } };
    if (problem?.kind === "blocked") return { text: appBlockedLine(problem.reason, serverName, problem.text) };
    if (loaded?.failure) {
      return loaded.failure.offline
        ? { text: t("app.strip.offline"), action: { label: t("app.strip.retry"), onClick: reloadNow } }
        : { text: loaded.failure.error };
    }
    const blocked = current?.blocked;
    if (blocked) {
      const text = appBlockedLine(blocked.reason, serverName, blocked.text);
      return blocked.reason === "signed-out" ? { text, action: { label: t("app.strip.signInAction"), onClick: signIn } } : { text };
    }
    if (payload.blocked) return { text: appBlockedLine(payload.blocked, serverName) };
    if (payload.live && payload.liveHeld) return { text: appLiveHeldLine(payload.liveHeld, botName) };
    return null;
  })();

  const noPage = !docKey || Boolean(loaded?.failure && !loaded.failure.offline);
  const state = collapsed ? "collapsed" : current ? "live" : noPage ? "unavailable" : slot.live ? "loading" : "idle";
  const infoId = `${uid}-info`;

  // The page says, once it has rendered, whether it opens with a heading of its own; a card whose page does not gets
  // the title above the preview. Until the page has spoken the preview stays covered, so nothing moves under the eye.
  const said = heading?.key === `${message.id}:${rev}` ? heading.opens : undefined;
  const opens = said ?? headings.get(`${message.id}:${rev}`);
  const undecided = compact && Boolean(current) && opens === undefined;
  const timing = undecided && arrived;
  const drawing = said === null;
  const frameKey = loaded?.key;
  useEffect(() => {
    if (!timing) return;
    const key = `${message.id}:${rev}`;
    const timer = setTimeout(() => {
      rememberHeading(key, false);
      setHeading({ key, opens: false });
    }, drawing ? HEADING_DRAWING_MS : HEADING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [timing, drawing, frameKey, message.id, rev]);
  // The title stays while the frame is away (the pool took its slot), so the card keeps its height.
  const titled = compact && opens === false;
  // The compact card clips the page at its natural size, so it reads as a preview of the real thing.
  const previewHeight = height + (titled ? CARD_TITLE_HEIGHT : 0);
  const boxHeight = compact ? Math.min(previewHeight, PAGE_PREVIEW_HEIGHT) : shownHeight;
  const revealed = !fit || sizeKnown;
  useHoldReadingPlace(row, fit && rowWidth !== null ? boxHeight : null);
  // Closing the page's pane puts the keyboard back on the page's open button: when the keyboard opened it, or the button
  // can be pointed at. A button only the keyboard reaches is left alone after a click on the page.
  const wasOpen = useRef(false);
  const openedByKey = useRef(false);
  useEffect(() => {
    const opener = wasOpen.current && !fullScreen && fit ? row.current?.querySelector<HTMLButtonElement>("[data-page-open]") : null;
    if (opener && (openedByKey.current || getComputedStyle(opener).pointerEvents !== "none")) opener.focus({ preventScroll: true });
    if (!fullScreen) openedByKey.current = false;
    wasOpen.current = fullScreen;
  }, [fullScreen, fit]);
  const frameEl = current ? (
    <AppFrame
      key={loaded!.key}
      doc={current}
      botId={botId}
      threadId={threadId}
      title={payload.title}
      // A frame of no size is never drawn by the browser, so a page held at 0 still loads in a frame of its starting size.
      height={shownHeight || height || FIT_START_HEIGHT}
      handle={frame}
      onHeight={onHeight}
      {...(fit ? { onLoaded, ...(!room && !fullScreen && !point.pointing ? { onOpen: () => { openedByKey.current = false; tools.fullScreen.toggle(); } } : {}) } : {})}
      {...(compact ? { onHeading } : {})}
      onProblem={setProblem}
      onTeardownRequested={onTeardownRequested}
      {...(page ? { maxHeight: fit ? FIT_MAX_HEIGHT : PAGE_HEIGHT.cap } : {})}
      {...(fit ? { fit: true } : {})}
      {...(canCite ? { onSelection: setSelection } : {})}
      {...onDraft}
    />
  ) : null;
  const body = collapsed ? null : fullScreen && current ? (
    <div data-app-box className={cn("relative w-full", bordered && !compact && "border-t border-ink/[0.08]")} style={{ height: boxHeight }}>
      {compact
        ? <AppPlaceholder height={boxHeight}><span className="ui-pill">{t("chat.preview.closePage")}</span></AppPlaceholder>
        : <AppPlaceholder height={boxHeight} open={() => setFullScreen(false)} label={t("chat.preview.exitFullScreen")} />}
    </div>
  ) : noPage ? (
    message.text ? <div dir="auto" className={cn("line-clamp-6 whitespace-pre-wrap text-[13px] leading-[18px] text-ink-secondary", compact ? "px-4 pt-3" : bordered ? "px-4 pb-3" : "pb-2")}>{message.text}</div> : null
  ) : (
    <div data-app-box className={cn("relative w-full", (compact || fit) && "overflow-hidden", bordered && !compact && "border-t border-ink/[0.08]", point.pointing && "ring-2 ring-inset ring-accent/60")}
      // The keyboard must not reach a preview that is covered: by the settling cover, or in a room by the card's opener.
      inert={(compact && Boolean(current) && (Boolean(room) || undecided) && !point.pointing) || undefined}
      style={{ height: boxHeight }}>
      {titled && <div data-page-title title={payload.title} className={CARD_TITLE}><bdi dir="auto">{payload.title}</bdi></div>}
      {fit ? (
        frameEl ? (
          // Until its size is known the frame loads unseen and out of the keyboard's reach, in a box of no height.
          <div data-page-frame inert={!revealed || undefined} className={cn(FIT_FRAME, "absolute inset-x-0 top-0", revealed ? "opacity-100" : "pointer-events-none opacity-0")}>{frameEl}</div>
        ) : shownHeight > 0 ? <FitSkeleton /> : null
      ) : frameEl ?? (
        <AppPlaceholder height={boxHeight - (titled ? CARD_TITLE_HEIGHT : 0)} loading={slot.live} open={slot.live ? undefined : reloadNow} />
      )}
      {undecided && (
        <div data-page-settling className="absolute inset-0 bg-composer">
          <AppPlaceholder height={boxHeight} loading />
        </div>
      )}
      {compact && current && !undecided && previewHeight > PAGE_PREVIEW_HEIGHT && (
        <div data-page-fade aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-composer to-transparent" />
      )}
    </div>
  );
  const info = infoOpen && <AppInfo id={infoId} network={payload.network ?? { connect: [], resources: [] }} bytes={payload.bytes ?? 0} bordered={bordered || compact} />;
  const reopen = collapsed && (
    <div className={cn("flex", bordered || compact ? "px-4 pb-3.5" : "pb-2", compact && "pt-3.5")}>
      <AppOpenButton label={t("app.openAgain")} onClick={reloadNow} />
    </div>
  );
  const kind = t("chat.preview.kind");

  return (
    <div
      ref={row}
      role="group"
      aria-label={t("app.aria.row", { title: payload.title })}
      data-app={message.id}
      data-app-state={state}
      data-app-source={payload.source}
      {...(page ? { "data-app-rev": rev } : {})}
      {...(room ? { "data-app-room": "" } : {})}
      className={cn("w-full text-start", compact ? CARD_WIDTH : WIDTH)}
    >
      {compact ? (
        <div className={APP_SURFACE}>
          <div className="group/page relative">
            {reopen}
            {body}
            <PageCardFooter
              title={payload.title}
              detail={version.last > 0 ? `${kind} · ${t("chat.preview.version", { n: version.rev + 1 })}` : kind}
              updated={version.flash}
              infoId={infoId}
              infoOpen={infoOpen}
              onInfo={() => setInfoOpen((open) => !open)}
              onReload={docKey ? reloadNow : undefined}
              reloading={fetching && Boolean(current)}
              {...(pane && current && !point.pointing ? { open: { pressed: fullScreen, onClick: tools.fullScreen.toggle } } : {})}
            />
            {room && current && !point.pointing && (
              <button type="button" data-page-open onClick={tools.fullScreen.toggle} aria-pressed={fullScreen}
                aria-label={t(fullScreen ? "chat.preview.closePage" : "chat.preview.openPage")}
                className="absolute inset-0 cursor-pointer rounded-2xl transition-colors duration-[120ms] hover:bg-ink/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus motion-reduce:transition-none" />
            )}
          </div>
          {info}
          {payload.done && <AppDone done={payload.done} bordered />}
          {strip && <AppStrip text={strip.text} action={strip.action} bordered />}
        </div>
      ) : fit ? (
        <div data-app-fit className="group/fit relative w-full">
          {reopen}
          {body}
          {current && !point.pointing && (
            <button type="button" data-page-open onClick={(event) => { openedByKey.current = event.detail === 0; tools.fullScreen.toggle(); }} aria-pressed={fullScreen}
              aria-label={t(pane ? (fullScreen ? "chat.preview.closePage" : "chat.preview.openPage") : (fullScreen ? "chat.preview.exitFullScreen" : "chat.preview.fullScreen"))}
              title={t(pane ? (fullScreen ? "chat.preview.closePage" : "chat.preview.openPage") : (fullScreen ? "chat.preview.exitFullScreen" : "chat.preview.fullScreen"))}
              className={fitOpenClass(gutter)}>
              {fullScreen ? <X aria-hidden="true" size={16} /> : <Maximize2 aria-hidden="true" size={15} />}
            </button>
          )}
          {payload.done && <AppDone done={payload.done} bordered={false} />}
          {strip && <AppStrip text={strip.text} action={strip.action} bordered={false} />}
        </div>
      ) : (
        <div className={cn(bordered ? APP_SURFACE : "w-full")}>
          <AppHeader
            title={payload.title}
            origin={origin}
            infoId={infoId}
            infoOpen={infoOpen}
            onInfo={() => setInfoOpen((open) => !open)}
            onReload={docKey ? reloadNow : undefined}
            reloading={fetching && Boolean(current)}
            bordered={bordered}
          />
          {page && <PageToolbar {...tools} className={bordered ? "px-4 pb-3" : "pb-2"} />}
          {page && <PageNotes version={version} point={point} share={share} save={save} room={room} className={bordered ? "px-4 pb-3" : "pb-2"} />}
          {info}
          {reopen}
          {body}
          {payload.done && <AppDone done={payload.done} bordered={bordered} />}
          {strip && <AppStrip text={strip.text} action={strip.action} bordered={bordered} />}
        </div>
      )}
      {page && fullScreen && current && (
        <PageFullScreen {...tools} title={payload.title} doc={current} botId={botId} threadId={threadId} handle={wide} close={() => { point.stop(); setSelection(null); setFullScreen(false); }} pane={pane} {...(fit ? { onChat: true } : {})}
          {...(canCite ? { onSelection: setSelection } : {})} {...onDraft} />
      )}
      {canCite && (
        <PageCitationButton
          selection={!point.pointing && selection ? { text: selection.text, point: { left: selection.left, top: selection.bottom + 8 } } : null}
          source={room && groupId
            ? { ownerType: "group", ownerId: groupId, threadId, messageId: message.id }
            : { ownerType: "bot", ownerId: botId, threadId, messageId: message.id }}
          onAdd={(citation, send) => {
            addCitationToDraft(room && groupId ? `group:${groupId}:${threadId}` : `bot:${botId}:${threadId}`, citation, send);
            if (!pane) { setSelection(null); setFullScreen(false); }
          }}
          onDismiss={() => setSelection(null)}
        />
      )}
    </div>
  );
}
