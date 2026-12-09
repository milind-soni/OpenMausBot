import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, ChevronLeft, Copy, Link2, Loader2, RotateCw } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { productName } from "@/lib/brand";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import type { PrivateNetwork } from "@/lib/devices";
import { t } from "@/lib/i18n";
import { codeUntil } from "@/lib/pairing-time";
import { customOrigin, customProblem, optionKey, shareOptions, type ShareAddresses, type ShareOption } from "@/lib/share-addresses";
import { api } from "@/state/api";
import { Segmented } from "../bot-panel/rows";
import { Select } from "../Select";
import { SETTINGS_INPUT, SettingsMark } from "../SettingsPrimitives";
import type { SettingsShell } from "../settings/settings-shell";
import { lastInputWasKeys, withinPage } from "./AddDevicePanel";
import { Waiting } from "./CodeCard";
import { PAIR_WATCH_MS } from "./PairCodePanel";

const CARD = "settings-card relative flex flex-col gap-5 rounded-[12px] bg-menu p-4 after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_0.5px_var(--settings-edge)] after:content-['']";
const BODY = "text-[13px] leading-[18px] text-ink-secondary";
const LABEL = "text-[13px] font-medium leading-[18px] text-ink";

/** The person's own computer or browser, or someone else's, who only chats and answers approvals. */
type Audience = "own" | "guest";
type Scope = "full" | "chat";
interface Offer { id: string; code: string; expiresAt: number; link: string; lanOpen?: boolean; lanError?: string | null }

const KIND = { tailnet: "devices.share.kind.tailnet", lan: "devices.share.kind.lan" } as const;
const CUSTOM = "custom";
const TAILNET_TRIES = 5;
const TAILNET_WAIT_MS = 600;
const TYPED_PROBLEM = { loopback: "devices.share.custom.loopback", "public-http": "devices.share.custom.publicHttp", invalid: "devices.share.custom.invalid" } as const;

/** On This computer's row: the one way to let another computer or a browser in. */
export function ShareRow({ onShare }: { onShare: () => void }) {
  return (
    <div data-share-row="" className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className="flex min-w-[min(100%,14rem)] flex-1 gap-3">
        <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center"><SettingsMark><Link2 /></SettingsMark></span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[14px] leading-5 text-ink">{t("devices.share.rowTitle")}</span>
          <span className={BODY}>{t("devices.share.rowLine")}</span>
        </div>
      </div>
      <button type="button" data-share-open="" onClick={onShare} className="ui-button ui-button-sm ms-auto shrink-0">{t("devices.share.open")}</button>
    </div>
  );
}

function LinkBox({ link }: { link: string }) {
  const { state, copy } = useCopyFeedback(link);
  return (
    <div className="flex min-w-0 items-start gap-2 rounded-lg bg-ink/[0.05] py-1 ps-3 pe-1">
      <code data-share-link="" className="min-w-0 flex-1 select-text py-1.5 font-mono text-[12px] leading-4 text-ink [overflow-wrap:anywhere]">{link}</code>
      <button type="button" data-share-copy="" onClick={copy} className="ui-button ui-button-sm shrink-0">
        {state === "copied" ? <Check size={14} aria-hidden="true" className="text-success" /> : <Copy size={14} aria-hidden="true" />}
        {t(state === "copied" ? "remote.serverPairing.copied" : state === "failed" ? "common.copyFailed" : "connect.copy")}
      </button>
    </div>
  );
}

function OptionLine({ option }: { option: ShareOption }) {
  return <span className="flex min-w-0 flex-col">
    <span className="text-[13px] leading-[18px] text-ink">{t(KIND[option.kind])}</span>
    <span className="break-all font-mono text-[12px] leading-4 text-ink-secondary">{option.host}</span>
  </span>;
}

export interface ShareComputerProps {
  network: PrivateNetwork | null;
  advanced: boolean;
  onBack: () => void;
  /** Lets other computers on the private network open this one: the network row's own switch, turned on. */
  onShareTailnet: () => Promise<void>;
  /** Someone signed in with a link, or a link was made or cancelled: the access list reads again. */
  onChanged: () => void;
  setSub?: SettingsShell["setSub"];
}

/**
 * Share this computer, in the page: who will connect, the address they reach it at (the best one picked; Change, and in
 * Advanced a typed address and what they may do), then one link that works once for ten minutes. Back keeps a link
 * the person may have copied (the access list shows it until it is used or ends); changing a choice cancels it.
 */
export function ShareComputerPanel({ network, advanced, onBack, onShareTailnet, onChanged, setSub }: ShareComputerProps) {
  const [audience, setAudience] = useState<Audience>("own");
  const [listed, setListed] = useState<ShareAddresses | null>(null);
  const [loading, setLoading] = useState(true);
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [custom, setCustom] = useState("");
  const [scope, setScope] = useState<Scope>("full");
  const [offer, setOffer] = useState<Offer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const open = useRef<Offer | null>(null);
  const known = useRef<Set<string> | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const customId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api<ShareAddresses>("/api/share/addresses");
      setListed(next);
      return next;
    } catch {
      setListed(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const cancelOpen = useCallback(() => {
    const unused = open.current;
    open.current = null;
    if (unused) void api(`/api/auth/pairing/${encodeURIComponent(unused.id)}`, { method: "DELETE" }).catch(() => {}).then(onChanged);
  }, [onChanged]);
  const reset = () => { cancelOpen(); setOffer(null); setConnected(null); setError(null); };

  const options = shareOptions(listed, network);
  const customUsable = advanced && listed !== null;
  const chosen = picked === CUSTOM && customUsable ? null : options.find((option) => optionKey(option) === picked) ?? options[0] ?? null;
  const typed = picked === CUSTOM && customUsable ? customOrigin(custom) : null;
  const typedProblem = picked === CUSTOM ? customProblem(custom) : null;
  const ready = picked === CUSTOM ? Boolean(typed) : Boolean(chosen);
  const showPicker = advanced || picking || options.length === 0;

  const create = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    setConnected(null);
    cancelOpen();
    try {
      let origin = picked === CUSTOM ? typed : chosen?.origin ?? null;
      if (picked !== CUSTOM && chosen?.turnOn) {
        await onShareTailnet();
        // The private network's listener comes up a moment after the switch: ask a few times before saying it didn't.
        for (let attempt = 0; attempt < TAILNET_TRIES && !origin; attempt++) {
          if (attempt) await new Promise((resolve) => window.setTimeout(resolve, TAILNET_WAIT_MS));
          origin = (await load())?.addresses.find((address) => address.kind === "tailnet")?.origin ?? null;
        }
        if (!origin) { setError(t("devices.share.error.privateNotReady")); return; }
      }
      const before = await api<{ sessions?: Array<{ id: string }> }>("/api/auth/sessions");
      known.current = new Set((before.sessions ?? []).map((one) => one.id));
      const made = await api<Offer>("/api/share/link", { method: "POST", body: JSON.stringify({ address: origin, audience, scope: audience === "own" && advanced ? scope : audience === "own" ? "full" : "chat" }) });
      open.current = made;
      setOffer(made);
      setNow(Date.now());
      onChanged();
      if (made.lanOpen !== undefined) void load();
    } catch (cause) {
      setError(t("devices.share.error.failed", { error: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      setBusy(false);
    }
  };

  // Like a phone's code: once the link is used, the device that signed in with it is the new session.
  useEffect(() => {
    if (!offer || connected) return;
    const poll = () => {
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      void Promise.all([
        api<{ sessions?: Array<{ id: string; label: string; person?: string }> }>("/api/auth/sessions", { background: true }),
        api<{ pairings?: Array<{ id: string }> }>("/api/auth/pairing", { background: true }),
      ]).then(([body, codes]) => {
        if ((codes.pairings ?? []).some((pairing) => pairing.id === offer.id)) {
          known.current = new Set([...(known.current ?? []), ...(body.sessions ?? []).map((one) => one.id)]);
          return;
        }
        const fresh = (body.sessions ?? []).find((one) => known.current && !known.current.has(one.id));
        if (!fresh) return;
        open.current = null;
        setConnected(fresh.person ?? fresh.label);
        onChanged();
      }).catch(() => {});
    };
    const timer = window.setInterval(poll, PAIR_WATCH_MS);
    return () => window.clearInterval(timer);
  }, [offer, connected, onChanged]);

  const backRef = useRef(onBack);
  backRef.current = onBack;
  useEffect(() => {
    if (lastInputWasKeys()) heading.current?.querySelector<HTMLElement>("[data-share-card] button:not([disabled])")?.focus({ preventScroll: true });
    else heading.current?.focus({ preventScroll: true });
    document.querySelector("[data-settings-scroll]")?.scrollTo?.({ top: 0 });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !withinPage(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      backRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const title = t("devices.share.title");
  useEffect(() => {
    setSub?.({ title, back: t("settings.page.devices"), onBack: () => backRef.current() });
    return () => setSub?.(null);
  }, [setSub, title]);

  const expired = offer !== null && offer.expiresAt <= now && !connected;
  const lanChosen = picked !== CUSTOM && chosen?.kind === "lan";
  return (
    <div ref={heading} tabIndex={-1} data-share-panel="" className="flex flex-col gap-4 outline-none!">
      <div className="flex flex-col gap-1 px-4">
        {!setSub && <>
          <button type="button" data-share-back="" onClick={onBack} aria-label={t("devicesPage.addFlow.backToList")}
            className="-ms-1.5 inline-flex h-7 w-fit cursor-pointer items-center gap-0.5 rounded-full pe-2 ps-1 text-[13px] font-medium leading-5 text-ink-secondary hover:bg-ink/[0.05] hover:text-ink">
            <ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" />{t("settings.page.devices")}
          </button>
          <h3 className="text-[17px] font-semibold leading-6 tracking-[-0.01em] text-ink">{title}</h3>
        </>}
        <p className={BODY}>{t("devices.share.lede", { app: productName() })}</p>
      </div>
      <div data-share-card="" className={CARD}>
        <div className="flex flex-col gap-2">
          <span className={LABEL}>{t("devices.share.who")}</span>
          <Segmented<Audience> label={t("devices.share.who")} attr="data-share-audience" value={audience}
            onChange={(next) => { if (next !== audience) { reset(); setAudience(next); } }}
            options={[{ value: "own", label: t("devices.share.who.own") }, { value: "guest", label: t("devices.share.who.guest") }]} />
        </div>

        <div data-share-address={chosen?.kind ?? (picked === CUSTOM ? CUSTOM : "none")} className="flex flex-col gap-2">
          <span className="flex items-center justify-between gap-3">
            <span className={LABEL}>{t("devices.share.address")}</span>
            {(showPicker || loading) && <button type="button" data-share-refresh="" disabled={loading} onClick={() => void load()} className="settings-quiet inline-flex cursor-pointer items-center gap-1">
              <RotateCw size={12} aria-hidden="true" className={cn(loading && "motion-safe:animate-spin")} />{t("devices.share.refresh")}
            </button>}
          </span>
          {loading && !listed ? <p aria-busy="true" className={cn(BODY, "flex items-center gap-2")}><Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" />{t("common.checking")}</p>
            : options.length === 0 && !customUsable ? <div data-share-none="" className="flex flex-col gap-1">
              <p className="text-[13px] leading-[18px] text-ink">{t("devices.share.none")}</p>
              <p className={BODY}>{t("devices.share.noneDo")}</p>
            </div>
            : !showPicker && chosen ? <span className="flex items-center justify-between gap-3">
              <OptionLine option={chosen} />
              <button type="button" data-share-change="" onClick={() => setPicking(true)} className="settings-quiet shrink-0 cursor-pointer">{t("devices.share.change")}</button>
            </span>
            : <div role="radiogroup" aria-label={t("devices.share.address")} className="flex flex-col gap-1">
              {options.length === 0 && <p data-share-none="" className={BODY}>{t("devices.share.none")} {t("devices.share.noneDo")}</p>}
              {[...options.map((option) => ({ key: optionKey(option), option })), ...(customUsable ? [{ key: CUSTOM, option: null }] : [])].map(({ key, option }) => {
                const on = (picked ?? (options[0] ? optionKey(options[0]) : CUSTOM)) === key;
                return <label key={key} data-share-option={option?.kind ?? CUSTOM} className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-ink/[0.04]">
                  <input type="radio" name="share-address" checked={on} onChange={() => { reset(); setPicked(key); }} className="mt-0.5 accent-(--color-accent)" />
                  {option ? <OptionLine option={option} /> : <span className="text-[13px] leading-[18px] text-ink">{t("devices.share.kind.custom")}</span>}
                </label>;
              })}
              {picked === CUSTOM && customUsable && <div className="flex flex-col gap-1 ps-8">
                <input id={customId} value={custom} onChange={(event) => { reset(); setCustom(event.target.value); }} aria-label={t("devices.share.kind.custom")}
                  aria-invalid={Boolean(typedProblem) || undefined} placeholder="https://maus.example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  className={cn(SETTINGS_INPUT, "font-normal")} />
                {typedProblem && <span role="alert" className="text-[12px] leading-4 text-danger">{t(TYPED_PROBLEM[typedProblem])}</span>}
              </div>}
            </div>}
          {chosen?.turnOn && picked !== CUSTOM && <p className="text-[12px] leading-4 text-ink-secondary">{t("devices.share.turnOnNote")}</p>}
          {lanChosen && <p data-share-lan-note="" className="text-[12px] leading-4 text-ink-secondary">{t("devices.share.lanNote")}</p>}
          {advanced && listed && <p data-share-port="" className="text-[12px] leading-4 text-ink-tertiary tabular-nums">{t("devices.share.port", { port: listed.port })}</p>}
        </div>

        {advanced && audience === "own" && <div className="flex flex-col gap-2">
          <span className={LABEL}>{t("devices.share.access")}</span>
          <Select value={scope} aria-label={t("devices.share.access")} data-share-scope=""
            onChange={(event) => { reset(); setScope(event.target.value === "chat" ? "chat" : "full"); }}>
            <option value="full">{t("remote.serverPairing.scope.admin")}</option>
            <option value="chat">{t("remote.serverPairing.scope.client")}</option>
          </Select>
        </div>}

        <p data-share-safety={audience} className="text-[12px] leading-4 text-ink-secondary">{t(audience === "own" ? "devices.share.safety" : "devices.share.guestCan", { app: productName() })}</p>

        {error && <p role="alert" className="text-[13px] leading-[18px] text-danger">{error}</p>}
        {!offer || expired ? <div className="flex flex-col items-start gap-2">
          {expired && <p className={BODY}>{t("remote.serverPairing.expired")}</p>}
          <button type="button" data-share-create="" disabled={busy || !ready} onClick={() => void create()} className="ui-button ui-button-primary inline-flex items-center gap-2">
            {busy && <Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" />}{t(busy ? "devices.share.creating" : "devices.share.create")}
          </button>
        </div> : <div data-share-offer="" className="flex flex-col gap-3">
          <LinkBox link={offer.link} />
          <span data-share-until="" className="text-[12px] leading-4 text-ink-tertiary">{codeUntil(offer.expiresAt)}</span>
          {audience === "guest" && <div data-share-qr="" className="self-start rounded-[12px] bg-white p-3 shadow-[inset_0_0_0_0.5px_var(--settings-edge)]">
            <QRCodeSVG value={offer.link} size={132} level="M" bgColor="#ffffff" fgColor="#111111" />
          </div>}
          <p className={BODY}>{audience === "guest" ? t("devices.share.guestStep", { app: productName() }) : t("devicesPage.addFlow.computerPasteOther", { app: productName() })}</p>
          {offer.lanOpen === false && <p role="alert" className="text-[13px] leading-[18px] text-danger">{t("devices.share.lanFailed")}</p>}
          <Waiting connected={connected} />
        </div>}
      </div>
    </div>
  );
}

