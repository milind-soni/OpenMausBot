import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { ChangeCustomerRequest, Customer, CustomerBot, CustomerChanged, CustomerTest } from "../../../shared/customers";
import { ACCESS_WORD, activityLine, botProblem, customerAccess, failureWords, refusalCodeWords, refusalWords, type Access } from "@/lib/customers";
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

/** A change that ends something: what is lost, then the one button. `typed`: the words to type before it can be pressed. */
function Ask({ title, action, danger = false, typed, busy, error, onClose, onConfirm, children }: {
  title: string; action: string; danger?: boolean; typed?: string; busy: boolean; error: string | null; onClose: () => void; onConfirm: () => void; children: ReactNode;
}) {
  const [text, setText] = useState("");
  const blocked = busy || (typed !== undefined && text !== typed);
  return (
    <SettingsDialog title={title} onClose={() => { if (!busy) onClose(); }} footer={<>
      <button type="button" data-autofocus="" className="ui-button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
      <button type="button" data-customer-confirm="" className={danger ? "ui-button !bg-danger !text-danger-ink disabled:opacity-40" : "ui-button ui-button-primary"} disabled={blocked} onClick={onConfirm}>{action}</button>
    </>}>
      <div className="flex flex-col gap-2 text-[13px] leading-[18px] text-ink-secondary">{children}</div>
      {typed !== undefined && <SettingsField label={t("customers.remove.type", { customer: typed })}>
        <input className={SETTINGS_INPUT} value={text} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} onChange={(event) => setText(event.target.value)} />
      </SettingsField>}
      {error && <p role="alert" className="text-[13px] leading-[18px] text-danger">{error}</p>}
    </SettingsDialog>
  );
}

const POLL_MS = 1_000;

function TestMessage({ customer, bots }: { customer: string; bots: readonly CustomerBot[] }) {
  const able = bots.filter((bot) => bot.state === "on");
  const [botId, setBotId] = useState("");
  const [message, setMessage] = useState(() => t("customers.test.hello"));
  const [sent, setSent] = useState<string | null>(null);
  const [result, setResult] = useState<CustomerTest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = result?.status === "running";
  const bot = able.find((one) => one.botId === botId) ?? able[0];

  useEffect(() => {
    if (!sent) return;
    let live = true;
    let timer = 0;
    const ask = () => void api<CustomerTest>(`/api/customers/test/${sent}`).then((next) => {
      if (!live) return;
      setResult(next);
      if (next.status === "running") timer = window.setTimeout(ask, POLL_MS);
    }).catch((failure: unknown) => { if (live) { setResult(null); setError(refusalWords(failure)); } });
    ask();
    return () => { live = false; window.clearTimeout(timer); };
  }, [sent]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!bot || !message.trim() || running) return;
    setError(null);
    setResult({ status: "running" });
    try {
      const { id } = await api<{ id: string }>("/api/customers/test", { method: "POST", body: JSON.stringify({ customer, botId: bot.botId, message: message.trim() }) });
      setSent(id);
    } catch (failure) {
      setResult(null);
      setError(refusalWords(failure));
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
            <input className={`${SETTINGS_INPUT} min-w-[12rem] flex-1`} aria-label={t("customers.test.title")} value={message} maxLength={2_000} disabled={running} onChange={(event) => setMessage(event.target.value)} />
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

type Asking = { kind: "stop" } | { kind: "remove" } | { kind: "keys"; bot: CustomerBot };

export function CustomerDetail({ customer, locked, onChanged }: { customer: Customer & { id: string }; locked: boolean; onChanged: (changed: CustomerChanged) => void }) {
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { id, bots } = customer;
  const access = customerAccess(bots);
  const nameOf = (botId: string) => bots.find((bot) => bot.botId === botId)?.name ?? botId;
  const closed = access === "off" || access === "hold";
  const serverOnly = bots.every((bot) => bot.detached);
  const run = async (request: ChangeCustomerRequest) => {
    setBusy(true);
    setError(null);
    try {
      const changed = await api<CustomerChanged>("/api/customers/change", { method: "POST", body: JSON.stringify(request) });
      setAsking(null);
      if (changed.failed.length) {
        const list = changed.failed.map((one) => `${nameOf(one.botId)}: ${refusalCodeWords(one.error)}`).join(" ");
        setError(t(request.action === "pause" ? "customers.stop.partly" : request.action === "resume" ? "customers.start.partly" : "customers.remove.partly", { list }));
      }
      onChanged(changed);
    } catch (failure) {
      setError(refusalWords(failure));
    } finally {
      setBusy(false);
    }
  };
  const ask = (next: Asking) => { setError(null); setAsking(next); };
  const dismiss = () => { setAsking(null); setError(null); };

  return <>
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
    {!locked && bots.some((bot) => bot.state === "on") && <TestMessage customer={id} bots={bots} />}
    <SettingsGroup label={t("customers.access.title")} block="customer-access">
      <SettingsRows>
        <SettingRow title={t(ACCESS_WORD[access])} subtitle={t(access === "on" ? "customers.access.on" : access === "partly" ? "customers.access.partly" : access === "off" ? "customers.access.off" : serverOnly ? "customers.bot.detached" : "customers.access.hold")}
          message={error && !asking ? <span role="alert" className="text-danger">{error}</span> : undefined}>
          {!locked && <>
            {!closed && <button type="button" data-customer-stop="" className="ui-button ui-button-sm" disabled={busy} onClick={() => ask({ kind: "stop" })}>{t("customers.stop.action")}</button>}
            {access !== "on" && !serverOnly && <button type="button" data-customer-start="" className="ui-button ui-button-sm" disabled={busy} onClick={() => void run({ action: "resume", customer: id })}>{t("customers.start.action")}</button>}
          </>}
        </SettingRow>
        {!locked && <SettingRow title={t("customers.remove.action")} subtitle={t("customers.remove.line")}>
          <button type="button" data-customer-remove="" className="ui-button ui-button-sm !text-danger" disabled={busy} onClick={() => ask({ kind: "remove" })}>{t("customers.remove.button")}</button>
        </SettingRow>}
      </SettingsRows>
    </SettingsGroup>
    {asking?.kind === "stop" && <Ask title={t("customers.stop.title", { customer: id })} action={t("customers.stop.action")} busy={busy} error={error} onClose={dismiss} onConfirm={() => void run({ action: "pause", customer: id })}>
      <p>{t("customers.stop.effect")}</p><p>{t("customers.stop.keeps")}</p><p>{t("customers.stop.own")}</p>
    </Ask>}
    {asking?.kind === "keys" && <Ask title={t("customers.keys.replaceTitle", { bot: asking.bot.name })} action={t("customers.keys.replace")} busy={busy} error={error} onClose={dismiss} onConfirm={() => void run({ action: "keys", customer: id, botId: asking.bot.botId })}>
      <p>{t("customers.keys.replaceEffect")}</p>
    </Ask>}
    {asking?.kind === "remove" && <Ask title={t("customers.remove.title", { customer: id })} action={t("customers.remove.action")} danger typed={id} busy={busy} error={error} onClose={dismiss} onConfirm={() => void run({ action: "remove", customer: id, confirm: id })}>
      <p>{t("customers.remove.effect")}</p><p>{t("customers.remove.keeps")}</p>
    </Ask>}
  </>;
}
