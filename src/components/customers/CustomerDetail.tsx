import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { ChangeCustomerRequest, Customer, CustomerBot, CustomerChanged, CustomerTest } from "../../../shared/customers";
import { cn } from "@/lib/cn";
import { ACCESS_WORD, activityLine, answerLost, botProblem, changeCustomers, customerAccess, failureWords, refusalCodeWords, refusalWords, type Access } from "@/lib/customers";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "../Avatar";
import { Select } from "../Select";
import { SettingsDialog } from "../settings/SettingsDialog";
import { SettingRow, SETTINGS_INPUT, SettingsField, SettingsGroup, SettingsMark, SettingsRows, StatusDot } from "../SettingsPrimitives";

const TONE: Record<Access, "success" | "warning" | null> = { on: "success", partly: "warning", off: null, hold: "warning" };

export function AccessWord({ access }: { access: Access }) {
  return <span data-customer-access={access} className="whitespace-nowrap text-[13px] leading-5 text-ink-secondary"><StatusDot tone={TONE[access]} />{t(ACCESS_WORD[access])}</span>;
}

/** The bot as the rest of the app draws it. */
export function CustomerBotIcon({ botId, name }: { botId: string; name: string }) {
  const bot = useStoreSelector((state) => state.bots.find((one) => one.id === botId));
  return bot ? <BotAvatar bot={bot} size={28} state="idle" animated={false} /> : <SettingsMark>{name.slice(0, 1)}</SettingsMark>;
}

/** A change to one customer: what it does, its ID typed, then the button. Security: a bot that got onto this page can still
 * press one button blindly, so every change here takes the typed ID as well. */
function Ask({ customer, title, action, danger = false, busy, error, onClose, onConfirm, children }: {
  customer: string; title: string; action: string; danger?: boolean; busy: boolean; error: string | null; onClose: () => void; onConfirm: () => void; children: ReactNode;
}) {
  const form = useId();
  const [text, setText] = useState("");
  const typed = text.trim();
  return (
    <SettingsDialog title={title} busy={busy} returnTo="[data-customer-stop], [data-customer-start]" onClose={() => { if (!busy) onClose(); }} footer={<>
      <button type="button" className="ui-button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="submit" form={form} data-customer-confirm="" className={danger ? "ui-button !bg-danger !text-danger-ink disabled:opacity-40" : "ui-button ui-button-primary"} disabled={busy || typed !== customer}>{action}</button>
    </>}>
      <div className="flex flex-col gap-2 text-[13px] leading-[18px] text-ink-secondary">{children}</div>
      <form id={form} onSubmit={(event) => { event.preventDefault(); if (!busy && typed === customer) onConfirm(); }}>
        <SettingsField label={t("customers.confirm.type", { customer })} hint={typed !== customer && typed.toLowerCase() === customer.toLowerCase() ? t("customers.confirm.capitals") : undefined}>
          <input data-customer-typed="" className={SETTINGS_INPUT} value={text} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} onChange={(event) => setText(event.target.value)} />
        </SettingsField>
      </form>
      {error && <p role="alert" className="text-[13px] leading-[18px] text-danger">{error}</p>}
    </SettingsDialog>
  );
}

const POLL_MS = 1_000;
/** The longest wait before an answer that got lost is asked for again; the first is a second, and each one doubles. */
const LOST_POLL_MS = 16_000;

/** `message` is its customer's: what was typed is still there when a stopped bot is on again. */
function TestMessage({ customer, bots, settled, load, message, setMessage }: { customer: string; bots: readonly CustomerBot[]; settled: () => boolean; load: () => void; message: string; setMessage: (message: string) => void }) {
  const able = bots.filter((bot) => bot.state === "on");
  const [botId, setBotId] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [result, setResult] = useState<CustomerTest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = result?.status === "running";
  const bot = able.find((one) => one.botId === botId) ?? able[0];

  useEffect(() => {
    if (!sent) return;
    let live = true;
    let timer = 0;
    let wait = POLL_MS;
    const ask = () => void api<CustomerTest>(`/api/customers/test/${sent}`, { timeoutMs: LOST_POLL_MS }).then((next) => {
      if (!next.status) throw new Error("answer cut off");
      if (!live) return;
      setResult(next);
      wait = POLL_MS;
      if (next.status === "running") timer = window.setTimeout(ask, wait);
    }).catch((failure: unknown) => {
      if (!live) return;
      // The bot goes on answering, and costs money, whether or not this page hears of it.
      if (answerLost(failure)) {
        timer = window.setTimeout(ask, wait);
        wait = Math.min(wait * 2, LOST_POLL_MS);
        return;
      }
      setResult(null);
      setError(refusalWords(failure));
      load();
    });
    ask();
    return () => { live = false; window.clearTimeout(timer); };
  }, [sent, load]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!bot || !message.trim() || running || !settled()) return;
    setError(null);
    setResult({ status: "running" });
    try {
      const { id } = await api<{ id: string }>("/api/customers/test", { method: "POST", body: JSON.stringify({ customer, botId: bot.botId, message: message.trim() }) });
      if (!id) throw new Error("answer cut off");
      setSent(id);
    } catch (failure) {
      setResult(null);
      setError(refusalWords(failure, t("customers.error.testLost")));
      load();
    }
  };

  return (
    <SettingsGroup label={t("customers.test.title")} block="customer-test" footnote={t("customers.test.note")}>
      <SettingsRows>
        <form className="flex flex-col gap-3 px-4 py-3" onSubmit={(event) => void send(event)}>
          <div className="flex flex-wrap items-center gap-2">
            {able.length > 1 && <Select aria-label={t("customers.test.bot")} value={bot?.botId} disabled={running} onChange={(event) => setBotId(event.target.value)}>
              {able.map((one) => <option key={one.botId} value={one.botId}>{one.name}</option>)}
            </Select>}
            <input className={cn(SETTINGS_INPUT, "h-7 min-w-[12rem] flex-1 touch:min-h-10")} aria-label={t("customers.test.title")} placeholder={t("customers.test.hello")} value={message} maxLength={2_000} readOnly={running} onChange={(event) => setMessage(event.target.value)} />
            <button type="submit" className="ui-button" disabled={running || !message.trim()}>{t("customers.test.send")}</button>
          </div>
          {running && <p role="status" className="flex items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary"><Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" />{t("customers.test.waiting")}</p>}
          {result?.status === "answered" && <p role="status" data-customer-reply="" className="max-h-60 select-text overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-ink/[0.05] px-3 py-2 text-[13px] leading-[18px] text-ink">{result.reply || t("customers.test.empty")}</p>}
          {result?.status === "needs_approval" && <p role="status" className="text-[13px] leading-[18px] text-warning">{t("customers.test.approval")}</p>}
          {result?.status === "failed" && <p role="alert" className="text-[13px] leading-[18px] text-danger">{failureWords(result.reason)}</p>}
          {error && <p role="alert" className="text-[13px] leading-[18px] text-danger">{error}</p>}
        </form>
      </SettingsRows>
    </SettingsGroup>
  );
}

type Asking = { kind: "stop" | "start" | "remove" } | { kind: "keys"; bot: CustomerBot };

/** `twin`: another customer whose ID differs only in capital letters. `settled`: use-settled-view.ts. `load` reads the list again. */
export function CustomerDetail({ customer, twin, locked, settled, load, onChanged }: { customer: Customer & { id: string }; twin: string | null; locked: boolean; settled: () => boolean; load: () => void; onChanged: (changed: CustomerChanged) => void }) {
  const [asking, setAsking] = useState<Asking | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { id, bots } = customer;
  const access = customerAccess(bots);
  const nameOf = (botId: string) => bots.find((bot) => bot.botId === botId)?.name ?? botId;
  const serverOnly = bots.every((bot) => bot.detached);
  /** The bots Turn on changes: one stopped keeps its keys, one on hold gets new ones. */
  const toStart = bots.filter((bot) => bot.state !== "on" && !bot.detached), newKeys = toStart.some((bot) => bot.state === "hold");
  const canStop = access !== "off" && !serverOnly;
  const run = async (request: ChangeCustomerRequest) => {
    if (!settled()) return;
    setBusy(true);
    setError(null);
    try {
      const changed = await changeCustomers("/api/customers/change", request);
      setAsking(null);
      if (changed.failed.length) {
        const list = changed.failed.map((one) => `${nameOf(one.botId)}: ${refusalCodeWords(one.error)}`).join(" ");
        setError(t(request.action === "pause" ? "customers.stop.partly" : request.action === "resume" ? "customers.start.partly" : "customers.remove.partly", { list }));
      }
      onChanged(changed);
    } catch (failure) {
      setError(refusalWords(failure, request.action === "keys" || request.action === "resume" && newKeys ? t("customers.error.lostKeys") : undefined));
      load();
    } finally {
      setBusy(false);
    }
  };
  const ask = (next: Asking) => {
    if (!settled()) return;
    setError(null);
    setAsking(next);
  };
  const dialog = { customer: id, busy, error, onClose: () => { setAsking(null); setError(null); } };

  return <>
    {twin && <p data-customer-twin="" className="break-words px-4 text-[13px] leading-[18px] text-ink-secondary">{t("customers.twin", { other: twin })}</p>}
    <SettingsGroup label={t(bots.length === 1 ? "customers.bot.one" : "customers.bot.many")} block="customer-bots">
      <SettingsRows icons>
        {bots.map((bot) => {
          const problem = botProblem(bot);
          return (
            <SettingRow key={bot.botId} title={bot.name} leading={<CustomerBotIcon botId={bot.botId} name={bot.name} />} subtitle={activityLine([bot])} message={problem ?? undefined}>
              {bots.length > 1 && <AccessWord access={bot.state} />}
              {!locked && !bot.detached && <button type="button" data-customer-keys-replace={bot.botId} className="ui-button ui-button-sm" onClick={() => ask({ kind: "keys", bot })}>{t("customers.keys.replace")}</button>}
            </SettingRow>
          );
        })}
      </SettingsRows>
    </SettingsGroup>
    {!locked && bots.some((bot) => bot.state === "on") && <TestMessage customer={id} bots={bots} settled={settled} load={load} message={message} setMessage={setMessage} />}
    <SettingsGroup label={t("customers.access.title")} block="customer-access">
      <SettingsRows>
        <SettingRow title={t(ACCESS_WORD[access])} subtitle={t(access === "on" ? "customers.access.on" : access === "partly" ? "customers.access.partly" : access === "off" ? "customers.access.off" : serverOnly ? "customers.bot.detached" : "customers.access.hold")}
          message={error && !asking ? <span role="alert" className="text-danger">{error}</span> : undefined}>
          {!locked && <>
            {canStop && <button type="button" data-customer-stop="" className="ui-button ui-button-sm" disabled={busy} onClick={() => ask({ kind: "stop" })}>{t("customers.stop.action")}</button>}
            {toStart.length > 0 && <button type="button" data-customer-start="" className="ui-button ui-button-sm" disabled={busy} onClick={() => ask({ kind: "start" })}>{t("customers.start.action")}</button>}
          </>}
        </SettingRow>
        {!locked && <SettingRow title={t("customers.remove.action")} subtitle={t("customers.remove.line")}>
          <button type="button" data-customer-remove="" className="ui-button ui-button-sm !text-danger" disabled={busy} onClick={() => ask({ kind: "remove" })}>{t("customers.remove.button")}</button>
        </SettingRow>}
      </SettingsRows>
    </SettingsGroup>
    {asking?.kind === "stop" && <Ask {...dialog} title={t("customers.stop.title", { customer: id })} action={t("customers.stop.action")} onConfirm={() => void run({ action: "pause", customer: id })}>
      <p>{t("customers.stop.effect")}</p><p>{t("customers.stop.keeps")}</p><p>{t("customers.stop.own")}</p>
    </Ask>}
    {asking?.kind === "start" && <Ask {...dialog} title={t("customers.start.title", { customer: id })} action={t("customers.start.action")} onConfirm={() => void run({ action: "resume", customer: id })}>
      {toStart.some((bot) => bot.state === "off") && <p>{t(newKeys ? "customers.start.same" : "customers.start.effect")}</p>}
      {newKeys && <p>{t("customers.start.newKeys")}</p>}
    </Ask>}
    {asking?.kind === "keys" && <Ask {...dialog} title={t("customers.keys.replaceTitle", { bot: asking.bot.name })} action={t("customers.keys.replace")} onConfirm={() => void run({ action: "keys", customer: id, botId: asking.bot.botId })}>
      <p>{t(asking.bot.paused || access === "off" ? "customers.keys.replaceStopped" : asking.bot.state === "hold" ? "customers.keys.replaceHold" : "customers.keys.replaceEffect")}</p>
    </Ask>}
    {asking?.kind === "remove" && <Ask {...dialog} title={t("customers.remove.title", { customer: id })} action={t("customers.remove.action")} danger onConfirm={() => void run({ action: "remove", customer: id, confirm: id })}>
      <p>{t("customers.remove.effect")}</p><p>{t("customers.remove.keeps")}</p>
    </Ask>}
  </>;
}
