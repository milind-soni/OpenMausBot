import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { choiceOf, diffOf, leftOutOf, lockKey, newBotsKey, requestOf, sameChoice, summaryOf, type McpAccessChoice, type McpAccessView } from "@/lib/mcp-server-access";
import { api } from "@/state/store";

import { McpBotChoice } from "./McpBotChoice";

type Saved = McpAccessView & { written?: string[]; undo?: string };
type Failure = Error & { status?: number; body?: { code?: string; view?: McpAccessView; undo?: string } };
/** Where keyboard focus goes after the next render: into the sheet when it opens, onto the changes when they are reviewed, back to Change when it closes. */
type FocusTarget = "sheet" | "review" | "change";

const names = (rows: readonly { name: string }[]) => rows.map((row) => row.name).join(", ");
const invalidUndo = ({ status, body }: Failure): boolean => status === 410 || body?.code === "stale" || body?.code === "partial";

/** One server's Bots section: who has it, and a sheet to change it. Reads and saves through
 * /api/mcp/servers/:name/bots, so a stale screen is refused and nothing here writes a bot directly. */
export function McpServerBotAccess({ server, summary, enabled = true, disabled = false, autoOpen = false, onChanged }: {
  server: string;
  /** What the server list said of who has it. The bots themselves are read when the person opens the sheet. */
  summary?: Pick<McpAccessView, "state" | "newBots" | "templateDecides" | "locked" | "pending">;
  enabled?: boolean;
  disabled?: boolean;
  /** Opens the sheet on arrival: the server was added and its choice of bots has to be finished. */
  autoOpen?: boolean;
  onChanged?: () => void;
}) {
  const path = `/api/mcp/servers/${encodeURIComponent(server)}/bots`;
  const [view, setView] = useState<McpAccessView | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reading, setReading] = useState(false);
  const [choice, setChoice] = useState<McpAccessChoice | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const generation = useRef(0);
  const [focusNext, setFocusNext] = useState<FocusTarget | null>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const reviewRef = useRef<HTMLDivElement>(null);
  const whyId = useId();
  const sheetId = useId();

  const read = useCallback(async () => {
    const mine = ++generation.current;
    setLoadError(false);
    try {
      const next = await api<McpAccessView>(path);
      if (mine === generation.current) setView(next);
      return next;
    } catch {
      if (mine === generation.current) setLoadError(true);
      return null;
    }
  }, [path]);
  useEffect(() => {
    if (!focusNext) return;
    if (focusNext === "sheet") sheetRef.current?.querySelector<HTMLElement>('input[type="radio"]:checked, input[type="radio"]')?.focus();
    else if (focusNext === "review") reviewRef.current?.focus();
    else changeRef.current?.focus();
    setFocusNext(null);
  }, [focusNext]);
  // The list was read again: what it said is newer than a view read before it.
  useEffect(() => { generation.current += 1; setView((current) => (current && choice === null ? null : current)); }, [summary, enabled]);

  const shown = view ?? summary ?? null;
  const live = view?.enabled ?? enabled;
  const nameOf = (id: string) => view?.bots.find((bot) => bot.id === id)?.name;
  const said = shown ? summaryOf(shown.state, nameOf) : null;
  const text = said ? t(said.key, said.params) : "";
  const line = shown && said ? `${live ? text : t("mcpAccess.summary.whenOn", { summary: text })} · ${t(newBotsKey(shown))}` : "";
  const locked = shown?.locked;
  const open = async () => {
    setReading(true);
    setMessage(null);
    const next = await read();
    setReading(false);
    // Whatever read finished is what the sheet starts from, with the draft taken from it: a list refresh that landed meanwhile
    // makes the summary newer, not this read wrong, and a save is checked against the server's own fingerprint.
    if (!next) return;
    setView(next);
    setChoice(choiceOf(next));
    setReviewing(false);
    setFocusNext("sheet");
  };
  const close = () => { setChoice(null); setReviewing(false); setFocusNext("change"); };
  useEffect(() => { if (autoOpen) void open(); }, [autoOpen]);
  const failed = (cause: unknown) => {
    const error = cause as Failure;
    const next = error.body?.view;
    if (next) setView(next);
    const code = error.body?.code;
    const now = next ? t(next.enabled ? "mcpAccess.state.on" : "mcpAccess.state.off") : null;
    const text = code === "stale" ? t("mcpAccess.stale")
      : code === "not_saved" && now ? t("mcpAccess.notSaved", { state: now })
        : code === "partial" ? t(error.body?.undo ? "mcpAccess.undoPartial" : next?.enabled ? "mcpAccess.partialOn" : "mcpAccess.partial")
          : t("mcpAccess.failed", { error: error.message });
    setMessage({ tone: code === "partial" || code === "not_saved" ? "warn" : "error", text });
    if (!next) void read();
    onChanged?.();
  };

  const save = async () => {
    if (!choice) return;
    setSaving(true);
    try {
      if (!view) return;
      const request = requestOf(choice);
      if (!request) return;
      const done = await api<Saved>(path, { method: "POST", body: JSON.stringify({ ...request, fingerprint: view.fingerprint }) });
      setView(done);
      setUndo(done.undo ?? null);
      setMessage({ tone: "ok", text: t("mcpAccess.saved") });
      close();
      onChanged?.();
    } catch (cause) {
      if (invalidUndo(cause as Failure)) setUndo(null);
      failed(cause);
      close();
    } finally {
      setSaving(false);
    }
  };
  const undoLast = async () => {
    if (!undo) return;
    setSaving(true);
    try {
      setView(await api<McpAccessView>(`${path}/undo`, { method: "POST", body: JSON.stringify({ token: undo }) }));
      setUndo(null);
      setMessage({ tone: "ok", text: t("mcpAccess.undone") });
      onChanged?.();
    } catch (cause) {
      const { body } = cause as Failure;
      if (body?.undo) setUndo(body.undo);
      else if (invalidUndo(cause as Failure)) setUndo(null);
      failed(cause);
    } finally {
      setSaving(false);
    }
  };

  const diff = choice && view ? diffOf(view, choice) : null;
  const unchanged = choice && view ? !view.pending && sameChoice(view, choice) : true;
  const needsBots = choice?.mode === "selected" && choice.selected.size === 0;
  const why = choice && view && diff ? (diff.blocked.length > 0 ? t("mcpAccess.review.blocked", { bots: names(diff.blocked) }) : !needsBots && unchanged && choice.mode !== "current" ? t("mcpAccess.review.nothing") : null) : null;
  const pending = (view?.pending ?? summary?.pending) === true;
  const canUndo = Boolean(undo && !choice);
  return (
    <div data-mcp-access={server} className="mt-3 border-t border-hairline/40 pt-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-medium text-ink">{t("mcpAccess.title")}</span>
        <span data-mcp-access-summary className="min-w-0 flex-1 text-[12px] text-ink-secondary">{line}</span>
        {(!locked || choice) && <button ref={changeRef} type="button" aria-expanded={Boolean(choice)} aria-controls={sheetId} disabled={disabled || saving || reading} onClick={choice ? close : () => void open()} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-ink hover:bg-raised disabled:opacity-40 touch:min-h-10 touch:px-3.5">{reading && <Loader2 size={12} className="animate-spin" />}{t("mcpAccess.change")}</button>}
      </div>
      {pending && <div data-mcp-access-pending role="status" className="mt-1 text-[12px] text-warning">{t("mcpAccess.pending")}</div>}
      {locked && <div data-mcp-access-locked className="mt-1 text-[12px] text-ink-secondary">{t(lockKey(locked))}</div>}
      {loadError && !view && <div role="alert" className="mt-2 text-[12px] text-danger">{t("mcpAccess.loadFailed")} <button type="button" onClick={() => void open()} className="underline touch:min-h-10">{t("mcpAccess.retry")}</button></div>}
      {(message || canUndo) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
          {message && <span role={message.tone === "ok" ? "status" : "alert"} className={message.tone === "ok" ? "text-success" : message.tone === "warn" ? "text-warning" : "text-danger"}>{message.text}</span>}
          {canUndo && <button type="button" disabled={saving || reading} onClick={() => void undoLast()} className="underline disabled:opacity-40 touch:min-h-10">{t("mcpAccess.undo")}</button>}
        </div>
      )}
      <div id={sheetId} hidden={!choice}>{choice && diff && view && (
        <div ref={sheetRef} data-mcp-access-sheet role="group" aria-label={t("mcpAccess.title")} className="mt-3 rounded-xl border border-hairline/60 bg-raised/40 p-3"
          onKeyDown={(event) => { if (event.key === "Escape" && !saving) { event.stopPropagation(); close(); } }}>
          <McpBotChoice name={`mcp-access-${server}`} bots={view.bots} choice={choice} disabled={saving || reviewing} currentNote={t("mcpAccess.current", { bots: names(leftOutOf(view)) })}
            onChange={(next) => { setChoice(next); setReviewing(false); }} />
          {reviewing && (
            <div ref={reviewRef} tabIndex={-1} data-mcp-access-review role="region" aria-label={t("mcpAccess.review.title")} className="-mx-2 mt-2 space-y-1 rounded-lg px-2 py-1 text-[12px] text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-focus">
              {unchanged && <p>{t("mcpAccess.review.nothing")}</p>}
              {diff.gains.length > 0 && <p>{t("mcpAccess.review.gain", { bots: names(diff.gains) })}</p>}
              {diff.losses.length > 0 && <p>{t("mcpAccess.review.lose", { bots: names(diff.losses) })}</p>}
              {diff.busy.length > 0 && <p>{names(diff.busy)}: {t("mcpAccess.busyNote")}</p>}
              {diff.blocked.length > 0 && <p role="alert" className="text-danger">{t("mcpAccess.review.blocked", { bots: names(diff.blocked) })}</p>}
              <p>{t("mcpAccess.review.same")}</p>
            </div>
          )}
          {why && <p id={whyId} data-mcp-access-why role="note" className={diff.blocked.length > 0 ? "mt-3 text-[12px] text-danger" : "mt-3 text-[12px] text-ink-secondary"}>{why}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={close} className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised touch:min-h-10">{t("mcpAccess.cancel")}</button>
            <button type="button" disabled={saving || unchanged || needsBots || diff.blocked.length > 0} aria-describedby={why ? whyId : undefined}
              onClick={() => { if (reviewing) void save(); else { setReviewing(true); setFocusNext("review"); } }}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-white disabled:opacity-50 touch:min-h-10">
              {saving && <Loader2 size={13} className="animate-spin" />}{reviewing ? t("mcpAccess.save") : t("mcpAccess.review.title")}
            </button>
          </div>
        </div>
      )}</div>
    </div>
  );
}
