// The card a bot puts up when its person asks it to move: over the message box while it asks (where to, the one or two
// things that change most, Move or Not now), then a line in the chat that follows the move to its end. Move goes to main
// (electron/move-asks-main.mjs), on this computer's page only: any other page or a browser says to open the chat there.
import { useEffect, useState, type ReactNode } from "react";
import { ArrowRightLeft, Check, Loader2, Monitor, X } from "lucide-react";
import { cloudOfferView } from "@/lib/cloud-offer-popup";
import { rememberCloudPopupHere } from "@/lib/cloud-popup";
import { ipcErrorText } from "@/lib/cloud-send";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { promotionsEnabled } from "@/lib/feature-flags";
import { firstPlace, moveAskBot, moveAskLine, moveAskPlace, moveAskTitle, movePlaces, placeDetail, placeName } from "@/lib/move-ask";
import { openPlaceBot } from "@/lib/place-chat";
import { HERE, livesOnKey, MY_CLOUD, placeMoveLine, refreshPlaceMoves, usePlaceMoves, type PlaceMoveFacts } from "@/lib/place-move";
import { useCloudOffer } from "@/lib/use-cloud-offer";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { Bot, Message } from "@/state/store";
import type { MovePlace } from "../../shared/move-ask.ts";
import type { PlaceKey } from "../../shared/place-ids";
import { useCloudOffered } from "./automations/cloud-offered";
import { useCloudPlan } from "./ProIntroduction";
import { ASK_DARK_PRIMARY, ASK_QUIET_BUTTON, ASK_SECONDARY_BUTTON, AskError } from "./AskCard";
import { PlaceIcon, PlaceRow } from "./LivesOn";
import { backLines, carriedLines } from "./MoveBack";
import { useMoveChangeLines } from "./MoveChanges";
import { confirmLines, homeLine } from "./MoveToPlace";

const bridge = () => (typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.placeMove);

/** What moving there changes, as "Move to" says it before its own Move; read from both places by main. `code`: what they
 * say of the bot's project that goes along, which Move then agrees to; null, it stays. `reading`: not known yet, so Move waits. */
function useFacts(id: string, from: string, to: MovePlace | null, bot: string): { lines: string[]; code: string[] | null; reading: boolean } {
  const [known, setKnown] = useState<{ key: string; facts: PlaceMoveFacts | null } | null>(null);
  const toCloud = from === HERE && to?.kind === "my-cloud";
  const key = to && to.state === "ready" && !toCloud ? to.key : null;
  const cloud = useMoveChangeLines(toCloud && to?.state === "ready" ? id : null);
  useEffect(() => {
    const page = bridge();
    if (!key || !page) return;
    let alive = true;
    void page.facts(id, key).catch(() => null).then((facts) => { if (alive) setKnown({ key, facts }); });
    return () => { alive = false; };
  }, [id, key]);
  if (toCloud) return cloud;
  if (!to || !key || known?.key !== key) return { lines: [], code: null, reading: Boolean(to && key && bridge()) };
  const facts = known.facts, said = (lines: string[]) => ({ lines, code: facts?.code?.goes ? facts.code.said ?? [] : null, reading: false }), names = { bot, place: placeName(to), from: facts?.from?.name ?? "" };
  if (from === HERE) return said(confirmLines(facts, names, false, to.kind === "own-server" || to.kind === "home-computer" ? to.kind : undefined));
  if (!facts?.from) return { lines: [], code: null, reading: false };
  if (to.key === HERE) return said(backLines(facts, names, false));
  // The card's own line says to keep this computer awake.
  return said(carriedLines(facts, names, to.key === MY_CLOUD, false, to.kind === "home-computer" ? to.kind : undefined).filter((line) => line !== t("placeMove.relay.carries")));
}

/** Whether My Cloud reaches the bot's working folder on this computer now, so that closing it takes the folder away; null
 * until this computer has said. `id`: a bot that lives on My Cloud. */
function useFolderHere(id: string | null): boolean | null {
  const [known, setKnown] = useState<{ id: string; here: boolean | null } | null>(null);
  useEffect(() => {
    const read = id ? window.ogb?.cloudSendPage?.moveChanges : undefined;
    if (!id || !read) return;
    let alive = true;
    void read([id]).catch(() => null).then((value) => { if (alive) setKnown({ id, here: value ? Boolean(value.facts.folder) && value.lending.folderLent : null }); });
    return () => { alive = false; };
  }, [id]);
  return known && known.id === id ? known.here : null;
}

/** The card over the message box while it asks. */
export function MoveAskPanel({ message, bot, threadId }: { message: Message; bot: Bot | undefined; threadId: string }) {
  const card = message.card!, ask = card.moveAsk!;
  const dispatch = useStoreDispatch();
  const known = usePlaceMoves();
  const bots = useStoreSelector((state) => state.bots);
  const at = moveAskBot(bot ?? { id: "" }, bots);
  const onComputer = Boolean(bridge()?.ask) && Boolean(bot);
  // A card raised as an offer keeps it: the app on this computer and its server settled that one may be made here.
  const plan = useCloudPlan(), offered = useCloudOffered(plan), promotions = useStoreSelector((state) => promotionsEnabled(state.config));
  // Bought already, a failed payment included: nothing is sold, and the card waits with them until My Cloud is there.
  const bought = plan?.view.kind === "paid" || plan?.view.kind === "purchase" || plan?.view.kind === "attention";
  // A bot that goes nowhere: this computer's own page offers a My Cloud, and nothing else is ever on its card.
  const stays = ask.stays === true, sells = !stays || at.from === HERE, over = stays && at.from === MY_CLOUD;
  const places = (onComputer && sells && at.movable && known.on ? movePlaces(known, at.from) : []).filter((one) => !stays || one.state === "setup").filter((one) => one.state !== "setup" || bought || offered || (ask.offer === true && promotions));
  // Asked again after a try that didn't start: the place they chose then.
  const [picked, setPicked] = useState<string | null>(ask.error ? ask.place?.key ?? null : null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const place = places.find((candidate) => candidate.key === picked) ?? firstPlace(ask.to, places);
  const price = cloudOfferView(useCloudOffer(place?.state === "setup" && offered, plan?.account?.offer), plan?.account ?? null).price;
  const name = bot?.name ?? t("approval.someone");
  // No My Cloud yet: the card offers one and moves nothing. Whether it will take a move is known only once it is there,
  // so what the card says of it then is a copy, which always goes.
  const setup = place?.state === "setup", offer = setup && !bought;
  const facts = useFacts(at.id, at.from, place, name);
  const listed = !stays && places.length > 0 && (open || !place);
  const why = error ?? ask.error ?? null;
  const deny = () => {
    setBusy(true);
    // Not now to the offer: the Cloud popup rests as well.
    if (offer) rememberCloudPopupHere(Date.now());
    dispatch({ type: "decideRequest", threadId, requestId: card.requestId!, behavior: "deny", onError: (reason) => { setBusy(false); setError(reason); } });
  };
  const move = () => {
    const page = bridge();
    if (!page?.ask || !place) return;
    setBusy(true);
    setError(null);
    void page.ask({ id: card.requestId!, botId: at.id, bot: name, code: facts.code }, place.key).then(refreshPlaceMoves, (cause: unknown) => setError(ipcErrorText(cause) ?? t("placeMove.line.failed", { bot: name, place: placeName(place) })))
      .finally(() => setBusy(false));
  };
  // An offer seen on another page or on a phone's: that is not a move to confirm.
  const elsewhere = !onComputer && ask.offer === true && !ask.place;
  // Elsewhere there is nothing to choose: the app on the person's computer has the places.
  const only = stays || elsewhere ? (over || (onComputer && sells && !elsewhere) ? null : t("moveAsk.staysOpen")) : !onComputer ? t("moveAsk.onComputer", { bot: name }) : !at.movable && known.on ? t("moveAsk.notFromHere", { bot: name }) : null;
  // What a try that didn't start says is new on the card is said once.
  const lines = only ? [only] : [...facts.lines.filter((line) => !why?.includes(line)), ...(offer ? [t("moveAsk.copyLater", { bot: name }), ...(price ? [price] : [])] : setup ? [t("moveAsk.copyLater", { bot: name })] : place ? [t("moveAsk.onPhone", { bot: name })] : [])];
  return (
    <div role="region" aria-label={t("approval.aria.pending")} data-ask-card="move" data-look="approval-card" data-shell="kicker" data-move-ask={place?.key ?? ""} className="px-4 pb-4 pt-3.5">
      <div className="flex min-w-0 items-start gap-2">
        <span aria-hidden="true" className="flex h-[22px] shrink-0 items-center text-ink-secondary">{place ? <PlaceIcon place={place} /> : stays ? <Monitor size={16} /> : <ArrowRightLeft size={16} />}</span>
        <h3 dir="auto" data-approval-title="" className="min-w-0 flex-1 break-words text-[15px] font-semibold leading-[22px] text-ink">{offer ? t("cloudOffer.title") : setup ? t("homeScreen.setup") : stays || elsewhere ? t(over ? "computerAsk.state.ended" : "moveAsk.stays", { bot: name }) : moveAskTitle(name, onComputer ? place : ask.place)}</h3>
        {place && places.length > 1 && !open && <button type="button" data-move-ask-change="" disabled={busy} onClick={() => setOpen(true)} className={cn(ASK_QUIET_BUTTON, "my-0 -me-2")}>{t("livesOn.change")}</button>}
      </div>
      {listed && <div role="menu" aria-label={t("placeMove.moveTo")} data-move-ask-places="" className="mt-2 flex max-h-56 flex-col gap-0.5 overflow-y-auto">
        {places.map((candidate) => <PlaceRow key={candidate.key} place={{ key: candidate.key, kind: candidate.kind, name: candidate.name, here: false, make: null }} title={placeName(candidate)} detail={placeDetail(candidate)}
          checked={candidate.key === place?.key} disabled={busy || (candidate.state !== "ready" && candidate.state !== "setup")} data={{ "data-move-ask-place": candidate.key, "data-place-move-state": candidate.state }}
          onClick={() => { setPicked(candidate.key); setOpen(false); setError(null); }} />)}
      </div>}
      {!setup && !stays && !elsewhere && <p dir="auto" data-move-ask-note="" className="mt-1 line-clamp-3 break-words text-[13px] leading-[18px] text-ink-secondary">{t("moveAsk.then", { note: ask.note })}</p>}
      {lines.map((line) => <p key={line} dir="auto" data-move-ask-line="" className="mt-1 break-words text-[13px] leading-[18px] text-ink-secondary">{line}</p>)}
      {why && <AskError className="mt-2">{why}</AskError>}
      <div data-ask-actions="" className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button type="button" data-move-ask-action="deny" disabled={busy} onClick={deny} className={ASK_SECONDARY_BUTTON}>{t("computerAsk.action.notNow")}</button>
        {!only && known.on && places.length > 0 && (setup
          ? <button type="button" data-move-ask-action="setup" disabled={busy} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" })} className={ASK_DARK_PRIMARY}>{t(offer ? "cloudOffer.buy" : "pro.openCloudSettings")}</button>
          : <button type="button" data-move-ask-action="move" disabled={busy || !place || facts.reading} aria-busy={busy || undefined} onClick={move} className={ASK_DARK_PRIMARY}>{t("cloudSend.botMove.confirm")}</button>)}
      </div>
    </div>
  );
}

/** The card's line in the chat once it was answered: how the move goes, and where the bot lives in the end. Only a card
 * whose move is over says this computer can be closed. */
export function MoveAskRow({ message, name, threadId }: { message: Message; name: string; threadId?: string }) {
  const card = message.card!, ask = card.moveAsk!;
  const dispatch = useStoreDispatch();
  const known = usePlaceMoves();
  const bot = useStoreSelector((state) => state.bots.find((one) => one.threadId === threadId || one.tasks?.some((task) => task.threadId === threadId)));
  const bots = useStoreSelector((state) => state.bots);
  const [error, setError] = useState<string | null>(null);
  const page = bridge();
  const at = bot ? moveAskBot(bot, bots) : null;
  const going = ask.state === "waiting" || ask.state === "moving";
  const run = going && page ? known.more?.asks?.find((entry) => entry.id === card.requestId)?.move ?? null : null;
  const line = run && run.state !== "done" ? placeMoveLine({ ...run, bot: { ...run.bot, name } }) : null;
  const failed = line?.kind === "failed";
  // The card says where the bot went; only this computer's own line for it says whether it is still there.
  const place = page ? moveAskPlace(ask, known.here?.id) : ask.place ?? null, here = place?.kind === "this-computer";
  const mine = !ask.by || ask.by === known.here?.id;
  const own = at && bots.find((one) => one.id === at.id), now = own ? livesOnKey(own) ?? HERE : at?.from ?? null;
  const lives = ask.state === "moved" && Boolean(page) && place !== null && place.key !== null && now === place.key;
  const folderHere = useFolderHere(lives && now === MY_CLOUD ? at!.id : null);
  const link = "font-medium text-accent-text underline underline-offset-2 hover:text-ink";
  const then = (work: Promise<unknown> | undefined) => { void work?.then(refreshPlaceMoves, (cause: unknown) => setError(ipcErrorText(cause))); };
  const more: ReactNode[] = [];
  if (going && page && mine) more.push(<span key="awake" data-move-ask-awake="">{t("placeMove.relay.carries")}</span>);
  if (lives) {
    if (place.kind === "home-computer") more.push(...homeLine("home-computer", name).map((text) => <span key="home">{text}</span>));
    if (ask.wentOn === false) more.push(<span key="write">{t("moveAsk.writeToGoOn", { bot: name })}</span>);
    if (!here && (now !== MY_CLOUD || folderHere === false)) more.push(<span key="close" data-move-ask-closable="" className="text-ink-secondary">{t("moveAsk.closable")}</span>);
  }
  const elsewhere = lives && place.key !== placeKey(bot!) ? place.key : null;
  return (
    <div role="status" data-approval-row="settled" data-move-ask-row={ask.state} className="flex w-full max-w-[840px] flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] leading-5 text-ink-tertiary">
      {going && !failed ? <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin self-center motion-reduce:animate-none" />
        : ask.state === "moved" ? <Check size={14} aria-hidden="true" className="shrink-0 self-center text-success" /> : <X size={14} aria-hidden="true" className="shrink-0 self-center" />}
      <span dir="auto" data-move-ask-text="" className={cn("min-w-0 break-words", (going || ask.state === "moved") && "text-ink-secondary")}>{ask.state !== "declined" ? "" : ask.offer && !place ? `${t("cloudOffer.title")} · ` : `${moveAskTitle(name, place)} `}{line?.text ?? moveAskLine(ask, place, name, lives)}</span>
      {more}
      {error && <span role="alert" className="text-danger">{error}</span>}
      {run?.state === "failed" && <button type="button" data-move-ask-retry="" className={link} onClick={() => then(run.to.key === MY_CLOUD && !run.from && !run.cancel ? window.ogb?.cloudSendPage?.botMoveRetry?.(run.bot.id) : page?.retry(run.bot.id))}>{t("cloudSend.strip.retry")}</button>}
      {ask.state === "waiting" && threadId && <button type="button" data-move-ask-cancel="" className={link}
        onClick={() => dispatch({ type: "decideRequest", threadId, requestId: card.requestId!, behavior: "deny", onError: setError })}>{t("placeMove.cancel")}</button>}
      {run?.cancel && ask.state === "moving" && <button type="button" data-move-ask-cancel="" className={link} onClick={() => then(page?.cancel(run.bot.id))}>{t("placeMove.cancel")}</button>}
      {elsewhere && <button type="button" data-move-ask-open="" className={link}
        onClick={() => { if (elsewhere === HERE) dispatch({ type: "select", id: at!.id }); else void openPlaceBot(at!.id, dispatch, elsewhere as PlaceKey); }}>{t("chat.page.open")}</button>}
    </div>
  );
}

/** The place whose copy of the chat this page shows: this computer's, or the one the bot is opened from. */
const placeKey = (bot: Bot): string => /^(cloud|s[0-9a-f]{8}):/.exec(bot.id)?.[1] ?? HERE;
