import { Check, Copy, ExternalLink, FileUp, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { track } from "@/lib/analytics";
import { openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { useScrimClose } from "@/hooks/use-modal-dialog";
import { useCopyFeedback } from "@/lib/copy-text";
import { foundExports, grokConnector, grokErrorText, lookForGrokBot, MAUSBOT_GROK_TEMPLATE_URL, NOTHING_FOUND, previewGrokMove, runGrokMove, type GrokAsset, type GrokBrought, type GrokConnector, type GrokHistory, type GrokLook, type GrokPreview, type GrokReport, type GrokWaiting } from "@/lib/grok-move";
import { t } from "@/lib/i18n";
import { localSetupImport } from "@/lib/setup-import";
import { api } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import type { LocaleKey } from "@/locales";
import { GROK_EXPORT_ALL_PROMPT, GROK_EXPORT_MAX_CHARS, GROK_EXPORT_PROMPT, parseGrokExportWithConflicts, type GrokBot, type GrokMergeConflict } from "../../shared/grok-import";
import { GrokLink, grokReachLine } from "./GrokConnector";

const PRIMARY = "ui-button ui-button-primary min-h-9 px-4 text-[14px]";
const SECONDARY = "ui-button min-h-9 px-4 text-[14px]";
const LINE = "text-[13px] leading-relaxed text-ink-secondary";
const NONE_WAITING: GrokWaiting = { pages: [], files: 0 };

/** A Bot as one heading and a count per kind; a kind it has none of is left out. */
export function BotCounts({ heading, skills, routines, memories, notes, handover, skillsOff, history, waiting = NONE_WAITING, brought }: {
  heading: string; skills: number; routines: number; memories: number; notes: number; handover: boolean; skillsOff: readonly string[]; history?: GrokHistory;
  waiting?: GrokWaiting;
  brought?: GrokBrought;
}) {
  const came = brought && "pages" in brought ? brought : null;
  const rows = [
    [t("grokMove.count.skills"), skills], [t("grokMove.count.routines"), routines], [t("grokMove.count.memories"), memories], [t("grokMove.count.notes"), notes],
    [t("grokMove.count.messages"), history && "messages" in history ? history.messages : 0],
    [t("grokMove.count.pages"), came ? came.pages : waiting.pages.length], [t("grokMove.count.files"), came ? came.files : waiting.files],
  ] as const;
  return (
    <section data-grok-move-bot className="flex flex-col gap-1.5">
      <h3 className="break-words text-[15px] font-semibold text-ink">{heading}</h3>
      <dl className="flex flex-col gap-1 text-[14px]">
        {rows.filter(([, count]) => count > 0).map(([label, count]) => (
          <div key={label} className="flex items-baseline justify-between gap-4">
            <dt className="text-ink-secondary">{label}</dt>
            <dd className="tabular-nums text-ink">{count}</dd>
          </div>
        ))}
      </dl>
      {handover && <p data-grok-move-handover className={LINE}>{t("grokMove.handover")}</p>}
      {skillsOff.length > 0 && <p className={LINE}>{t("grokMove.skillsOff", { names: skillsOff.join(", ") })}</p>}
      {history && "reason" in history && <p className={LINE}>{t(`grokMove.history.${history.reason}` as LocaleKey)}</p>}
      {waiting.pages.length > 0 && <p data-grok-move-pages className={LINE}>{t("grokMove.pagesNamed", { names: waiting.pages.join(", ") })}</p>}
      {brought && <BroughtLines brought={brought} />}
    </section>
  );
}

function BroughtLines({ brought }: { brought: GrokBrought }) {
  if ("reason" in brought) return <p role="alert" className={LINE}>{t("grokMove.brought.failed")}</p>;
  return brought.skipped.length > 0 && <p role="alert" className={LINE}>{t("grokMove.brought.skipped", { names: brought.skipped.join(", ") })}</p>;
}

export function GrokMoveLines({ paused, history = null, files = null, apps, moved, unreadable, failed = [], merged = [] }: { paused: string | null; history?: string | null; files?: string | null; apps: number; moved: readonly string[]; unreadable: readonly string[]; failed?: readonly string[]; merged?: readonly string[] }) {
  const lines = [
    history,
    paused,
    files,
    apps === 1 ? t("grokMove.appsOne") : apps > 1 ? t("grokMove.appsMany", { count: apps }) : null,
    moved.length ? t("grokMove.alreadyHere", { names: moved.join(", ") }) : null,
    unreadable.length ? t("grokMove.unreadable", { names: unreadable.join(", ") }) : null,
    failed.length ? t("grokMove.notAdded", { names: failed.join(", ") }) : null,
    ...merged.map((name) => t("grokMove.warning.mergedFields", { name })),
  ].filter((line) => line !== null);
  return lines.length > 0 && <div className="flex flex-col gap-1">{lines.map((line) => <p key={line} className={LINE}>{line}</p>)}</div>;
}

const NO_CONNECTOR: Pick<GrokConnector, "available" | "connectorUrl" | "reach"> = { available: false };
const POLL_MS = 3_000;

/** The other way over: a link Grok Bot is given once, which any Bot there uses to send every Bot through. */
function ConnectGrokBot({ url, reach, names, error, busy, onConnect, onUse }: {
  url: string | undefined; reach: GrokConnector["reach"]; names: readonly string[]; error: boolean; busy: boolean; onConnect: () => void; onUse: () => void;
}) {
  const ask = t("grokMove.connect.askPrompt");
  const { state: copied, copy } = useCopyFeedback(ask);
  const arrived = names.length > 0 && (
    <div data-grok-move-arrived role="status" className="mt-1 flex w-full items-center justify-between gap-3 rounded-xl border border-accent/40 bg-accent/[0.06] px-3 py-2">
      <span className="min-w-0 break-words text-[13px] text-ink">{t("grokMove.connect.arrived", { names: names.join(", ") })}</span>
      <button type="button" data-grok-move-use-arrived onClick={onUse} className={cn(PRIMARY, "shrink-0")}>{t("grokMove.useFound")}</button>
    </div>
  );
  return (
    <section data-grok-move-connect className="flex flex-col items-start gap-1.5">
      <h3 className="text-[14px] font-medium text-ink">{t("grokMove.connect.title")}</h3>
      <p className={LINE}>{t("grokMove.connect.hint")}</p>
      {url ? (
        <>
          <GrokLink url={url} />
          {reach !== "connected" && <p role="status" data-grok-move-reach={reach} className={LINE}>{t(grokReachLine(reach))}</p>}
          <p className={LINE}>{t("grokMove.connect.ask")}</p>
          <p data-grok-move-ask className={LINE}>{ask}</p>
          <button type="button" data-grok-move-copy-ask onClick={copy} className={cn(SECONDARY, "mt-1 inline-flex items-center gap-2")}>
            {copied === "copied" ? <Check size={15} /> : <Copy size={15} />}
            {copied === "copied" ? t("grokMove.copied") : copied === "failed" ? t("grokMove.copyFailed") : t("grokMove.connect.copyAsk")}
          </button>
          <p className={LINE}>{t("grokMove.connect.privacy")}</p>
          {MAUSBOT_GROK_TEMPLATE_URL ? (
            <button type="button" data-grok-move-template onClick={() => void openExternalLink(MAUSBOT_GROK_TEMPLATE_URL)} className={cn(SECONDARY, "mt-1 inline-flex items-center gap-2")}>
              <ExternalLink size={15} />{t("grokMove.connect.addBot")}
            </button>
          ) : null}
          {arrived}
        </>
      ) : (
        <>
          {arrived}
          <button type="button" data-grok-move-connect-start disabled={busy} onClick={onConnect} className={cn(SECONDARY, "mt-1 inline-flex items-center gap-2")}>
            {busy && <Loader2 size={15} className="animate-spin" />}{t("grokMove.connect.start")}
          </button>
        </>
      )}
      {error && <p role="alert" className="text-[13px] leading-relaxed text-danger">{t("grokMove.connect.failed")}</p>}
    </section>
  );
}

function BringBack({ connect, local, look, found, reply, error, onReply, onFiles, onFound }: {
  connect: ReactNode;
  local: boolean;
  look: GrokLook;
  found: ReturnType<typeof foundExports>;
  reply: string;
  error: string;
  onReply: (reply: string) => void;
  onFiles: (files: readonly File[]) => void;
  onFound: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const { state: copied, copy } = useCopyFeedback(GROK_EXPORT_PROMPT);
  const { state: copiedAll, copy: copyAll } = useCopyFeedback(GROK_EXPORT_ALL_PROMPT);
  return (
    <>
      <p className="text-[13px] leading-relaxed text-ink-secondary">{t("grokMove.intro")}</p>
      {connect}
      <section className="flex flex-col items-start gap-1.5">
        <h3 className="text-[14px] font-medium text-ink">{t("grokMove.step1")}</h3>
        <p className="text-[13px] leading-relaxed text-ink-secondary">{t("grokMove.step1Hint")}</p>
        {local && look.bots.length > 0 && <p data-grok-move-roster className="text-[13px] text-ink-secondary">{t("grokMove.roster", { names: look.bots.join(", ") })}</p>}
        <button type="button" data-grok-move-copy onClick={copy} className={cn(SECONDARY, "mt-1 inline-flex items-center gap-2")}>
          {copied === "copied" ? <Check size={15} /> : <Copy size={15} />}
          {copied === "copied" ? t("grokMove.copied") : copied === "failed" ? t("grokMove.copyFailed") : t("grokMove.copy")}
        </button>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{t("grokMove.allHint")}</p>
        <button type="button" data-grok-move-copy-all onClick={copyAll} className={cn(SECONDARY, "mt-1 inline-flex items-center gap-2")}>
          {copiedAll === "copied" ? <Check size={15} /> : <Copy size={15} />}
          {copiedAll === "copied" ? t("grokMove.copied") : copiedAll === "failed" ? t("grokMove.copyFailed") : t("grokMove.copyAll")}
        </button>
      </section>
      <section className="flex flex-col gap-1.5">
        <h3 className="text-[14px] font-medium text-ink">{t("grokMove.step2")}</h3>
        <p className="text-[13px] leading-relaxed text-ink-secondary">{t("grokMove.step2Hint")}</p>
        {found.bots.length > 0 && (
          <div data-grok-move-found className="mt-1 flex items-center justify-between gap-3 rounded-xl border border-accent/40 bg-accent/[0.06] px-3 py-2">
            <span className="min-w-0 break-words text-[13px] text-ink">{t("grokMove.found", { names: found.bots.map((bot) => bot.name).join(", ") })}</span>
            <button type="button" data-grok-move-use-found onClick={onFound} disabled={look.skipped.length > 0} className={cn(PRIMARY, "shrink-0")}>{t("grokMove.useFound")}</button>
          </div>
        )}
        {found.refused.map((item) => <p key={item.file} role="alert" className="text-[13px] leading-relaxed text-danger">{t("grokMove.refused", { file: item.file, reason: item.error })}</p>)}
        <textarea value={reply} onChange={(event) => onReply(event.target.value)} rows={4}
          aria-label={t("grokMove.replyLabel")} placeholder={t("grokMove.replyPlaceholder")}
          className="mt-1 w-full resize-y rounded-xl border border-hairline/40 bg-inset px-3 py-2.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none" />
        {error && <p role="alert" className="text-[13px] leading-relaxed text-danger">{error}</p>}
        <div>
          <button type="button" onClick={() => picker.current?.click()} className={cn(SECONDARY, "inline-flex items-center gap-2")}><FileUp size={15} />{t("grokMove.chooseFile")}</button>
          <input ref={picker} type="file" multiple accept=".json,.md,.txt,application/json,text/plain,text/markdown" className="hidden" onChange={(event) => { onFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
        </div>
      </section>
    </>
  );
}

/** Settings → Import → Move from Grok Bot: the message, what the Bot wrote, the preview, the import, the report. Nothing on
 * this computer is read until this dialog is open. */
export function GrokMoveDialog({ onClose, inline = false }: { onClose: () => void; inline?: boolean }) {
  const store = useStoreRef();
  const dispatch = store.dispatch;
  const cloudHome = useStoreSelector((state) => state.config?.cloudHome === true);
  const local = localSetupImport(cloudHome);
  const [look, setLook] = useState<GrokLook>(NOTHING_FOUND);
  const [reply, setReply] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<GrokPreview | null>(null);
  const [report, setReport] = useState<GrokReport | null>(null);
  const [importing, setImporting] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const scrim = useScrimClose(() => { if (!importing) onClose(); });

  const refresh = useCallback(() => {
    if (local) void lookForGrokBot().then(setLook);
  }, [local]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  useEffect(() => root.current?.focus({ preventScroll: true }), [preview, report]);

  const found = useMemo(() => foundExports(look.files, look.skipped), [look.files, look.skipped]);

  const onStart = !preview && !report;
  const [connector, setConnector] = useState(NO_CONNECTOR);
  const [arrivedFiles, setArrivedFiles] = useState<GrokLook["files"]>([]);
  const [assets, setAssets] = useState<GrokAsset[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [connectFailed, setConnectFailed] = useState(false);
  const lastSeq = useRef(0);
  /** The last arrival in the preview, when its Bots came through the link: a finished import lets go of it. */
  const viaLinkThrough = useRef(0);
  const arrivedFound = useMemo(() => foundExports(arrivedFiles), [arrivedFiles]);
  const arrived = arrivedFound.bots;
  const arrivedNames = useMemo(() => {
    const names = arrived.map((bot) => bot.name);
    for (const { bot } of assets) if (!names.some((name) => name.toLowerCase() === bot.toLowerCase())) names.push(bot);
    return names;
  }, [arrived, assets]);
  const takeConnector = useCallback((next: GrokConnector) => {
    setConnector({ available: next.available, ...(next.connectorUrl ? { connectorUrl: next.connectorUrl, reach: next.reach } : {}) });
    setAssets(next.connectorUrl ? next.assets : []);
    if (!next.connectorUrl) {
      lastSeq.current = 0;
      setArrivedFiles([]);
    } else if (next.seq > lastSeq.current) {
      // Two looks may overlap: each arrival is taken once.
      const fresh = next.arrived.filter((file) => Number(file.name) > lastSeq.current);
      lastSeq.current = next.seq;
      setArrivedFiles((files) => [...files, ...fresh]);
    }
  }, []);
  useEffect(() => {
    if (local) void grokConnector("GET").then(takeConnector, () => {});
  }, [local, takeConnector]);
  useEffect(() => {
    if (!connector.connectorUrl || !onStart) return;
    const poll = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void grokConnector("GET", lastSeq.current).then(takeConnector, () => {});
    };
    const timer = setInterval(poll, POLL_MS);
    const onVisibility = () => { if (document.visibilityState === "visible") poll(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [connector.connectorUrl, onStart, takeConnector]);
  const connect = async () => {
    setConnecting(true);
    setConnectFailed(false);
    await grokConnector("POST").then(takeConnector, () => setConnectFailed(true));
    setConnecting(false);
  };

  const show = async (read: () => { bots: GrokBot[]; conflicts: GrokMergeConflict[] }, fromLink = false) => {
    try {
      const { bots, conflicts } = read();
      viaLinkThrough.current = fromLink ? lastSeq.current : 0;
      const servers = await api<{ servers?: Array<{ name: string }> }>("/api/mcp/servers").then((answer) => answer.servers ?? [], () => []);
      setPreview(previewGrokMove(bots, { bots: store.state().bots, servers: new Set(servers.map((server) => server.name)), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, assets }, conflicts));
      setError("");
    } catch (cause) {
      setError(grokErrorText(cause));
    }
  };

  /** Several files are the parts of one split export, joined by Bot as the link joins them. One part that can't be read stops
   * them all, so a Bot never comes over with a part missing. */
  const readFiles = useRef<(files: readonly File[]) => void>(() => {});
  readFiles.current = (files) => {
    if (!files.length) return;
    const refusal = (file: string, reason: string) => (files.length > 1 ? t("grokMove.refused", { file, reason }) : reason);
    const tooLarge = files.find((file) => file.size > GROK_EXPORT_MAX_CHARS);
    if (tooLarge) return setError(refusal(tooLarge.name, t("grokMove.error.tooLarge")));
    const read = (file: File, order: number) => file.text().then(
      (text) => ({ name: file.name, modifiedAt: order, text }),
      (cause: unknown) => { throw new Error(refusal(file.name, grokErrorText(cause))); },
    );
    void Promise.all(files.map(read)).then((parts) => show(() => {
      const found = foundExports(parts);
      const [first] = found.refused;
      if (first) throw new Error(refusal(first.file, first.error));
      return found;
    }), (cause: unknown) => setError(grokErrorText(cause)));
  };
  // The chat box behind this dialog attaches any file dropped on the window, and one Send would hand a private export to its
  // model. So nothing behind the dialog sees a drag, on any step, and only the first step reads what was dropped.
  useEffect(() => {
    const hold = (event: DragEvent) => {
      event.stopPropagation();
      event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      hold(event);
      if (onStart) readFiles.current(Array.from(event.dataTransfer?.files ?? []));
    };
    const listeners = [["dragenter", hold], ["dragover", hold], ["dragleave", hold], ["drop", drop]] as const;
    for (const [type, listener] of listeners) window.addEventListener(type, listener, true);
    return () => {
      for (const [type, listener] of listeners) window.removeEventListener(type, listener, true);
    };
  }, [onStart]);

  const start = async () => {
    if (!preview) return;
    setImporting(true);
    const done = await runGrokMove(preview, dispatch, local);
    track("team_imported", { members: preview.plans.length, source: "grok", mode: "add", format: "package" });
    const through = viaLinkThrough.current;
    if (through && done.bots.length > 0 && done.failed.length === 0) {
      setArrivedFiles((files) => files.filter((file) => Number(file.name) > through));
      void grokConnector("POST", 0, through).catch(() => {});
    }
    setAssets([]);
    setReport(done);
    setPreview(null);
    setImporting(false);
  };
  const another = () => {
    setReport(null);
    setReply("");
    setError("");
    refresh();
  };

  const anyBrought = report ? [...report.bots, ...report.moved].some(({ brought }) => brought && "pages" in brought && brought.pages + brought.files > 0) : false;
  const panel = (
      <div ref={root} tabIndex={-1} {...(inline ? {} : { role: "dialog", "aria-modal": true, "aria-labelledby": "grok-move-title" })} data-grok-move={report ? "report" : preview ? "preview" : "start"}
        onKeyDown={(event) => {
          if (inline || event.key !== "Escape" || importing) return;
          event.preventDefault();
          event.stopPropagation();
          if (preview) setPreview(null);
          else onClose();
        }}
        className={inline ? "mt-3 flex flex-col rounded-lg border border-hairline/40 text-left outline-none" : "ui-modal animate-pop-in flex max-h-[min(720px,calc(100dvh-32px))] w-[560px] max-w-full flex-col overflow-hidden text-left outline-none"}>
        {(!inline || preview) && <><div className="flex h-[52px] shrink-0 items-center justify-between pl-4 pr-3">
          <h2 id="grok-move-title" className="text-[14px] font-semibold leading-[22px] text-ink">
            {preview ? t("grokMove.previewTitle") : t("settings.import.grokTitle")}
          </h2>
          {!inline && <button type="button" disabled={importing} onClick={onClose} aria-label={t("common.close")} title={t("common.close")}
            className="flex size-7 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-40">
            <X size={16} />
          </button>}
        </div>
        <div className="ui-modal-divider shrink-0" /></>}
        <div key={report ? "report" : preview ? "preview" : "start"} data-grok-move-body className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 [scrollbar-width:thin]">
          {report ? (
            <>
              {report.bots.map((bot) => <BotCounts key={bot.name} heading={t("grokMove.isHere", { name: bot.name })} {...bot} />)}
              {report.moved.flatMap(({ name, brought }) => !brought ? [] : [
                "pages" in brought && <p key={name} className={LINE}>{t("grokMove.movedBrought", { name, pages: brought.pages, files: brought.files })}</p>,
                <BroughtLines key={`${name} lines`} brought={brought} />,
              ])}
              {report.moved.flatMap(({ name, handover }) => !handover ? [] : [
                <p key={`${name} handover`} data-grok-move-handover={handover} {...(handover === "failed" ? { role: "alert" } : {})} className={LINE}>{t(handover === "written" ? "grokMove.movedHandover.written" : "grokMove.movedHandover.failed", { name })}</p>,
              ])}
              {report.moved.flatMap(({ name, history }) => !history ? [] : [
                <p key={name} className={LINE}>{"messages" in history ? t("grokMove.movedChat", { name, count: history.messages })
                  : t("grokMove.movedNoChat", { name, why: t(`grokMove.history.${history.reason}` as LocaleKey) })}</p>,
              ])}
              <GrokMoveLines paused={report.bots.some((bot) => bot.routines > 0) ? t("grokMove.pausedReport") : null} files={anyBrought ? t("grokMove.broughtWhere") : local ? t("grokMove.filesViaLink") : t("grokMove.filesStay")} apps={report.bots.reduce((total, bot) => total + bot.apps, 0)}
                moved={report.moved.flatMap(({ name, history, brought, handover }) => history || brought || handover ? [] : [name])} unreadable={report.unreadable} failed={report.failed} />
            </>
          ) : preview ? (
            <>
              {preview.plans.map((plan) => (
                <BotCounts key={plan.packageId} heading={plan.addedAs} skills={plan.skills.length} routines={plan.routines} memories={plan.memories} notes={plan.notes} handover={plan.handover !== null}
                  skillsOff={plan.skills.filter((skill) => !skill.on).map((skill) => skill.name)} {...(local ? { waiting: plan } : {})} />
              ))}
              <GrokMoveLines history={local ? t("grokMove.historyPreview") : null} paused={preview.plans.some((plan) => plan.routines > 0) ? t("grokMove.pausedPreview") : null}
                apps={preview.plans.reduce((total, plan) => total + plan.apps, 0)}
                moved={local ? [] : preview.moved.map(({ name }) => name)} unreadable={preview.unreadable} merged={preview.merged} />
              {local && preview.moved.length > 0 && <p className={LINE}>{t("grokMove.alreadyHereChats", { names: preview.moved.map(({ name }) => name).join(", ") })}</p>}
              {local && preview.moved.filter((moved) => moved.pages.length || moved.files).map((moved) => (
                <p key={moved.name} data-grok-move-waiting className={LINE}>{t("grokMove.movedWaiting", { name: moved.name, pages: moved.pages.length, files: moved.files })}</p>
              ))}
              {preview.moved.filter((moved) => moved.handover).map((moved) => (
                <p key={`${moved.name} handover`} data-grok-move-handover className={LINE}>{t("grokMove.movedHandover.comes", { name: moved.name })}</p>
              ))}
              {preview.noSetup.length > 0 && <p data-grok-move-no-setup className={LINE}>{t("grokMove.noSetup", { names: preview.noSetup.join(", ") })}</p>}
            </>
          ) : (
            <BringBack local={local} look={look} found={found} reply={reply} error={error} onReply={setReply}
              onFiles={(files) => readFiles.current(files)} onFound={() => void show(() => found)}
              connect={local && connector.available && (
                <ConnectGrokBot url={connector.connectorUrl} reach={connector.reach} names={arrivedNames} error={connectFailed} busy={connecting}
                  onConnect={() => void connect()} onUse={() => void show(() => arrivedFound, true)} />
              )} />
          )}
        </div>
        <div className="ui-modal-divider shrink-0" />
        <div className="flex shrink-0 justify-end gap-2 p-3">
          {report ? (
            <>
              <button type="button" data-grok-move-another onClick={another} className={SECONDARY}>{t("grokMove.another")}</button>
              <button type="button" data-grok-move-done onClick={onClose} className={PRIMARY}>{t("common.done")}</button>
            </>
          ) : preview ? (
            <>
              <button type="button" disabled={importing} onClick={() => setPreview(null)} className={SECONDARY}>{t("grokMove.back")}</button>
              <button type="button" data-grok-move-import disabled={importing || !(preview.plans.length || preview.moved.some((moved) => local || moved.handover))} onClick={() => void start()} className={cn(PRIMARY, "inline-flex items-center gap-2")}>
                {importing && <Loader2 size={15} className="animate-spin" />}
                {importing ? t("grokMove.importing") : t("grokMove.import")}
              </button>
            </>
          ) : (
            <button type="button" data-grok-move-continue disabled={!reply.trim()} onClick={() => void show(() => parseGrokExportWithConflicts(reply))} className={PRIMARY}>{t("onboarding.continue")}</button>
          )}
        </div>
      </div>
  );
  if (inline) return panel;
  return (
    <div className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" {...scrim}>
      {panel}
    </div>
  );
}
