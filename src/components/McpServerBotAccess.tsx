import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { choiceOf, diffOf, lockKey, newBotsKey, requestOf, sameChoice, summaryOf, type McpAccessChoice, type McpAccessView } from "@/lib/mcp-server-access";
import { api } from "@/state/store";

import { McpBotChoice } from "./McpBotChoice";

type Saved = McpAccessView & { written?: string[]; undo?: string };
type Failure = Error & { body?: { code?: string; view?: McpAccessView } };

const names = (rows: readonly { name: string }[]) => rows.map((row) => row.name).join(", ");

/** One server's Bots section: who has it, and a sheet to change it. Reads and saves through
 * /api/mcp/servers/:name/bots, so a stale screen is refused and nothing here writes a bot directly. */
export function McpServerBotAccess({ server, summary, enabled = true, disabled = false, onChanged }: {
  server: string;
  /** What the server list said of who has it. The bots themselves are read when the person opens the sheet. */
  summary?: Pick<McpAccessView, "state" | "newBots" | "templateDecides" | "locked">;
  enabled?: boolean;
  disabled?: boolean;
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
  // The list was read again: what it said is newer than a view read before it.
  useEffect(() => { generation.current += 1; setView((current) => (current && choice === null ? null : current)); }, [summary, enabled]);

  const shown = view ?? summary ?? null;
  const live = view?.enabled ?? enabled;
  const nameOf = (id: string) => view?.bots.find((bot) => bot.id === id)?.name ?? id;
  const said = shown ? summaryOf(shown.state, nameOf) : null;
  const text = said ? t(said.key, said.params) : "";
  const line = shown && said ? `${live ? text : t("mcpAccess.summary.whenOn", { summary: text })} · ${t(newBotsKey(shown))}` : "";
  const locked = shown?.locked;
  const open = async () => {
    setReading(true);
    setMessage(null);
    const next = view ?? await read();
    setReading(false);
    if (!next) return;
    setChoice(choiceOf(next));
    setReviewing(false);
  };
  const close = () => { setChoice(null); setReviewing(false); };
  const failed = (cause: unknown) => {
    const error = cause as Failure;
    if (error.body?.view) setView(error.body.view);
    const code = error.body?.code;
    setMessage({ tone: code === "partial" ? "warn" : "error", text: code === "stale" ? t("mcpAccess.stale") : code === "partial" ? t("mcpAccess.partial") : t("mcpAccess.failed", { error: error.message }) });
    if (!error.body?.view) void read();
    onChanged?.();
  };

  const save = async () => {
    if (!choice) return;
    setSaving(true);
    try {
      if (!view) return;
      const done = await api<Saved>(path, { method: "POST", body: JSON.stringify({ ...requestOf(choice), fingerprint: view.fingerprint }) });
      setView(done);
      setUndo(done.undo ?? null);
      setMessage({ tone: "ok", text: t("mcpAccess.saved") });
      close();
      onChanged?.();
    } catch (cause) {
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
      setUndo(null);
      failed(cause);
    } finally {
      setSaving(false);
    }
  };

  const diff = choice && view ? diffOf(view, choice) : null;
  const unchanged = choice && view ? sameChoice(view, choice) : true;
  const needsBots = choice?.mode === "selected" && choice.selected.size === 0;
  return (
    <div data-mcp-access={server} className="mt-3 border-t border-hairline/40 pt-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-medium text-ink">{t("mcpAccess.title")}</span>
        <span data-mcp-access-summary className="min-w-0 flex-1 text-[12px] text-ink-secondary">{line}</span>
        {!locked && !choice && <button type="button" disabled={disabled || saving || reading} onClick={() => void open()} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-ink hover:bg-raised disabled:opacity-40">{reading && <Loader2 size={12} className="animate-spin" />}{t("mcpAccess.change")}</button>}
      </div>
      {locked && <div data-mcp-access-locked className="mt-1 text-[12px] text-ink-secondary">{t(lockKey(locked))}</div>}
      {loadError && !view && <div role="alert" className="mt-2 text-[12px] text-danger">{t("mcpAccess.loadFailed")} <button type="button" onClick={() => void open()} className="underline">{t("mcpAccess.retry")}</button></div>}
      {message && (
        <div role={message.tone === "ok" ? "status" : "alert"} className={message.tone === "ok" ? "mt-2 flex items-center gap-2 text-[12px] text-success" : message.tone === "warn" ? "mt-2 text-[12px] text-warning" : "mt-2 text-[12px] text-danger"}>
          <span>{message.text}</span>
          {message.tone === "ok" && undo && <button type="button" disabled={saving} onClick={() => void undoLast()} className="underline disabled:opacity-40">{t("mcpAccess.undo")}</button>}
        </div>
      )}
      {choice && diff && view && (
        <div data-mcp-access-sheet className="mt-3 rounded-xl border border-hairline/60 bg-raised/40 p-3">
          <McpBotChoice name={`mcp-access-${server}`} bots={view.bots} choice={choice} disabled={saving || reviewing}
            onChange={(next) => { setChoice(next); setReviewing(false); }} />
          {reviewing && (
            <div data-mcp-access-review role="region" aria-label={t("mcpAccess.review.title")} className="mt-3 space-y-1 text-[12px] text-ink-secondary">
              {unchanged && <p>{t("mcpAccess.review.nothing")}</p>}
              {diff.gains.length > 0 && <p>{t("mcpAccess.review.gain", { bots: names(diff.gains) })}</p>}
              {diff.losses.length > 0 && <p>{t("mcpAccess.review.lose", { bots: names(diff.losses) })}</p>}
              {diff.busy.length > 0 && <p>{names(diff.busy)}: {t("mcpAccess.busyNote")}</p>}
              {diff.blocked.length > 0 && <p role="alert" className="text-danger">{t("mcpAccess.review.blocked", { bots: names(diff.blocked) })}</p>}
              <p>{t("mcpAccess.review.same")}</p>
            </div>
          )}
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={close} className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised">{t("mcpAccess.cancel")}</button>
            <button type="button" disabled={saving || unchanged || needsBots || diff.blocked.length > 0} onClick={() => (reviewing ? void save() : setReviewing(true))}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-white disabled:opacity-50">
              {saving && <Loader2 size={13} className="animate-spin" />}{reviewing ? t("mcpAccess.save") : t("mcpAccess.review.title")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
