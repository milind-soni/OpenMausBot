import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound, Loader2, LockKeyhole, ScanText, WholeWord } from "lucide-react";

import type { LoginBots } from "../../shared/logins";
import { MASKED_ENTRY_NAMES, VAULT_SECRET_NAME_MAX, type MaskedEntry, type MaskedEntrySource, type MaskedListing, type MaskedScrubber, type MaskedScrubberSource } from "../../shared/vault";
import { t } from "@/lib/i18n";
import { addMaskedWord, changeSecret, listMasked, removeMaskedWord, revealMasked } from "@/lib/vault";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { LoginBotPicker } from "./LoginForm";
import { SETTINGS_INPUT, SettingsEmptyRow, SettingsField, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

// Security: a revealed value lives only in its row's state, and is dropped on Hide, after REVEAL_MS, when the window
// loses focus or is hidden, and on unmount. It never goes into an attribute, a store or a log.

type Bots = ReadonlyArray<{ id: string; name: string }>;

const REVEAL_MS = 30_000;
const WORD_MIN = 4;
const ACTION = "ui-button ui-button-sm ui-button-ghost whitespace-nowrap";

// Maps, so a source a newer server adds finds no label instead of a missing key.
const SOURCE_LABELS = new Map<string, LocaleKey>(Object.entries({
  "vault-secret": "settings.vault.masked.source.vaultSecret",
  "login-password": "settings.vault.masked.source.loginPassword",
  totp: "settings.vault.masked.source.totp",
  "github-token": "settings.vault.masked.source.githubToken",
  onepassword: "settings.vault.masked.source.onepassword",
  bitwarden: "settings.vault.masked.source.bitwarden",
  custom: "settings.vault.masked.source.custom",
} satisfies Record<MaskedEntrySource, LocaleKey>));
type GeneratedName = keyof typeof MASKED_ENTRY_NAMES;
const NAME_LABELS = {
  customWord: "settings.vault.masked.name.customWord",
  githubToken: "settings.vault.masked.name.githubToken",
  onepasswordToken: "settings.vault.masked.name.onepasswordToken",
  bitwardenClientSecret: "settings.vault.masked.name.bitwardenClientSecret",
  bitwardenPassword: "settings.vault.masked.name.bitwardenPassword",
  bitwardenSecretsToken: "settings.vault.masked.name.bitwardenSecretsToken",
} satisfies Record<GeneratedName, LocaleKey>;
const LOCKED_NAMES = new Map<string, GeneratedName>(Object.entries({
  "onepassword:token": "onepasswordToken",
  "bitwarden:client-secret": "bitwardenClientSecret",
  "bitwarden:password": "bitwardenPassword",
  "bitwarden-secrets:access-token": "bitwardenSecretsToken",
} satisfies Record<string, GeneratedName>));
const SCRUBBER_LABELS = new Map<string, LocaleKey>(Object.entries({
  email: "settings.vault.masked.scrubber.email",
  icloud: "settings.vault.masked.scrubber.icloud",
  telegram: "settings.vault.masked.scrubber.telegram",
  boat: "settings.vault.masked.scrubber.boat",
} satisfies Record<MaskedScrubberSource, LocaleKey>));

const lengthText = (count: number) => count === 1 ? t("settings.vault.masked.length.one") : t("settings.vault.masked.length.other", { count });
const countText = (count: number) => count === 1 ? t("settings.vault.masked.scrubberCount.one") : t("settings.vault.masked.scrubberCount.other", { count });
const forbidden = (cause: unknown) => cause instanceof ApiError && cause.status === 403;

/** The server's own sentence when it sent one, else ours: never a bare status line. */
export function failure(cause: unknown, fallback: LocaleKey, refused: LocaleKey = "settings.vault.masked.forbidden"): string {
  if (cause instanceof ApiError && typeof cause.body?.error === "string" && cause.body.error) return cause.message;
  return t(forbidden(cause) ? refused : fallback);
}

function generatedName({ id, source }: Pick<MaskedEntry, "id" | "source">): GeneratedName | undefined {
  if (source === "custom") return "customWord";
  if (id.startsWith("github-token:")) return "githubToken";
  return LOCKED_NAMES.get(id);
}

/** A name the server made is translated; a name the person typed, or one a newer server made, is shown as it came. */
function entryName(entry: Pick<MaskedEntry, "id" | "source" | "name">): string {
  const generated = generatedName(entry);
  return generated && entry.name === MASKED_ENTRY_NAMES[generated] ? t(NAME_LABELS[generated]) : entry.name;
}

function botNames(value: LoginBots, bots: Bots): string {
  if (value === "all") return t("settings.logins.allBots");
  const names = value.flatMap((id) => bots.find((bot) => bot.id === id)?.name ?? []);
  return names.length ? names.join(", ") : t("settings.logins.noBots");
}

function useRevealed(id: string) {
  const [value, setValue] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Bumped by every hide, so an answer that arrives after one is dropped.
  const asked = useRef(0);
  const hide = useCallback(() => { asked.current += 1; setValue(null); }, []);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") hide(); };
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("blur", hide); document.removeEventListener("visibilitychange", hidden); };
  }, [hide]);
  useEffect(() => {
    if (value === null) return;
    const timer = setTimeout(hide, REVEAL_MS);
    return () => clearTimeout(timer);
  }, [value, hide]);
  const reveal = async () => {
    const mine = ++asked.current;
    setPending(true);
    try {
      const shown = await revealMasked(id);
      if (asked.current === mine) setValue(shown);
    } finally { setPending(false); }
  };
  return { value, pending, reveal, hide };
}

function EntryRow({ entry, bots, onChanged }: { entry: MaskedEntry; bots: Bots; onChanged: () => Promise<void> }) {
  const revealed = useRevealed(entry.id);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secret = entry.source === "vault-secret";
  const owned = entry.removable && (secret || entry.source === "custom");
  const Icon = !entry.removable ? LockKeyhole : secret ? KeyRound : WholeWord;
  const source = SOURCE_LABELS.get(entry.source);
  const name = entryName(entry);
  const run = async (work: () => Promise<void>, fallback: LocaleKey) => {
    setBusy(true);
    setError(null);
    try { await work(); }
    catch (cause) { setError(failure(cause, fallback)); }
    finally { setBusy(false); }
  };
  const toggle = () => {
    if (revealed.value === null) void run(revealed.reveal, "settings.vault.masked.revealError");
    else revealed.hide();
  };
  const remove = () => {
    if (!confirming) { setConfirming(true); return; }
    void run(async () => {
      revealed.hide();
      if (secret) await changeSecret(entry.id, { masked: false });
      else await removeMaskedWord(entry.id);
      await onChanged();
    }, "settings.vault.masked.changeError");
  };
  const cancel = () => { setConfirming(false); setError(null); };
  const meta = [source && t(source), botNames(entry.bots, bots), lengthText(entry.length)].filter((part): part is string => Boolean(part));
  const removeLabel = confirming
    ? t(secret ? "settings.vault.masked.stopConfirm" : "settings.vault.masked.removeConfirm")
    : t(secret ? "settings.vault.masked.stopFor" : "settings.vault.masked.removeFor", { name });
  return (
    <li className="@container flex flex-col gap-1 py-3" data-masked-row={entry.source}>
      <div className="flex min-w-0 items-start gap-2">
        <Icon size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-tertiary" />
        <div className="flex min-w-0 flex-1 flex-col gap-2 @lg:flex-row @lg:items-start">
          <div className="min-w-0 flex-1">
            <div dir="auto" className="truncate text-[13px] font-medium leading-[18px] text-ink" title={name}>{name}</div>
            <div className="text-[12px] leading-4 text-ink-tertiary">
              {meta.map((part, index) => <Fragment key={index}>{index > 0 && " · "}<span className="whitespace-nowrap">{part}</span></Fragment>)}
            </div>
          {!entry.removable && <div className="text-[12px] leading-4 text-ink-secondary" data-masked-locked>{t("settings.vault.masked.locked")}</div>}
          {owned && !secret && (revealed.value === null
            ? <div className="text-[12px] leading-4 text-ink-secondary"><span className="sr-only">{t("settings.vault.masked.hidden")}</span><span aria-hidden="true">••••••</span></div>
            : <code dir="auto" className="block break-all font-mono text-[12px] leading-4 text-ink" data-masked-value>{revealed.value}</code>)}
          </div>
          {owned && (
            <div className="flex flex-wrap gap-1 @lg:shrink-0 @lg:flex-nowrap">
              {!secret && <button type="button" className={ACTION} disabled={busy || revealed.pending} onClick={toggle}
                aria-label={t(revealed.value === null ? "settings.vault.masked.revealFor" : "settings.vault.masked.hideFor", { name })}>
                {t(revealed.value === null ? "settings.vault.masked.reveal" : "settings.vault.masked.hide")}
              </button>}
              <button type="button" className={ACTION} disabled={busy} onClick={remove} aria-label={removeLabel}>
                {confirming ? removeLabel : t(secret ? "settings.vault.masked.stop" : "settings.vault.masked.remove")}
              </button>
              {confirming && <button type="button" className={ACTION} disabled={busy} onClick={cancel}>{t("logins.cancel")}</button>}
            </div>
          )}
        </div>
      </div>
      {confirming && secret && <p className="ps-[22px] text-[12px] leading-4 text-ink-secondary" data-masked-stop-hint>{t("settings.vault.masked.stopHint")}</p>}
      {error && <p role="alert" className="ps-[22px] text-[12px] leading-4 text-danger">{error}</p>}
    </li>
  );
}

function ScrubberRow({ scrubber, label }: { scrubber: MaskedScrubber; label: LocaleKey }) {
  return (
    <li className="flex min-w-0 items-center gap-2 py-3" data-masked-scrubber={scrubber.source}>
      <ScanText size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-[18px] text-ink">{t(label)}</span>
      <span className="shrink-0 text-[12px] leading-4 tabular-nums text-ink-tertiary">{countText(scrubber.count)}</span>
    </li>
  );
}

function AddWordForm({ bots, onAdded, onCancel }: { bots: Bots; onAdded: () => Promise<void>; onCancel: () => void }) {
  const [word, setWord] = useState("");
  const [label, setLabel] = useState("");
  const [who, setWho] = useState<LoginBots>("all");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const problem = word.length < WORD_MIN ? "settings.vault.masked.tooShort" : who !== "all" && !who.length ? "settings.vault.masked.noBots" : null;
    if (problem) { setError(t(problem)); return; }
    const value = word;
    setWord("");
    setPending(true);
    setError(null);
    try {
      await addMaskedWord({ value, bots: who, ...(label.trim() ? { label: label.trim() } : {}) });
      await onAdded();
    } catch (cause) {
      setError(failure(cause, "settings.vault.masked.addError"));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3" aria-busy={pending} data-masked-form noValidate>
      <SettingsField label={t("settings.vault.masked.word")} hint={t("settings.vault.masked.wordHint")}>
        <input name="maskedWord" type="password" autoComplete="new-password" spellCheck={false} autoFocus value={word}
          onChange={(event) => setWord(event.target.value)} disabled={pending} className={SETTINGS_INPUT} />
      </SettingsField>
      <SettingsField label={t("settings.vault.masked.label")}>
        <input name="maskedLabel" type="text" autoComplete="off" spellCheck={false} maxLength={VAULT_SECRET_NAME_MAX} value={label} dir="auto"
          onChange={(event) => setLabel(event.target.value)} disabled={pending} className={SETTINGS_INPUT} />
      </SettingsField>
      <LoginBotPicker value={who} onChange={setWho} bots={bots} disabled={pending} />
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={pending} className="ui-button ui-button-md">{t("logins.cancel")}</button>
        <button type="submit" disabled={pending} className="ui-button ui-button-md ui-button-primary inline-flex items-center gap-1.5">
          {pending && <Loader2 size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}{t("settings.vault.masked.submit")}
        </button>
      </div>
    </form>
  );
}

function ListProblem({ text, onRetry }: { text: string; onRetry?: () => void }) {
  if (!onRetry) return <SettingsEmptyRow>{text}</SettingsEmptyRow>;
  return (
    <div role="alert" className="flex min-h-11 flex-wrap items-center gap-3 px-4 py-3 text-[13px] leading-[18px] text-danger">
      <span className="min-w-0 flex-1">{text}</span>
      <button type="button" className="ui-button ui-button-sm" onClick={onRetry}>{t("common.tryAgain")}</button>
    </div>
  );
}

export function MaskedWords({ bots, revision, onChange }: { bots: Bots; revision?: number; onChange?: () => void }) {
  const [listing, setListing] = useState<MaskedListing | null>(null);
  const [problem, setProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const [adding, setAdding] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await listMasked();
      if (request !== generation.current) return;
      setListing(next);
      setProblem(null);
    }
    catch (cause) { if (request === generation.current) setProblem({ text: failure(cause, "settings.vault.masked.loadError", "settings.vault.masked.adminOnly"), retry: !forbidden(cause) }); }
  }, []);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load, revision]);
  const removed = async (entry: MaskedEntry) => {
    setListing(current => current && { ...current, entries: current.entries.filter(row => row.id !== entry.id) });
    if (entry.source === "vault-secret") onChange?.();
    await load();
  };
  const retry = () => { setProblem(null); void load(); };
  const scrubbers = (listing?.scrubbers ?? []).flatMap((scrubber) => {
    const label = SCRUBBER_LABELS.get(scrubber.source);
    return label ? [{ scrubber, label }] : [];
  });
  const empty = listing !== null && !listing.entries.some((entry) => entry.removable);
  return (
    <SettingsGroup label={t("settings.vault.masked.title")} block="masked-words" description={t("settings.vault.masked.description")}
      footnote={t("settings.vault.masked.footnote")}
      actions={<button type="button" className="ui-button" disabled={listing === null || adding} onClick={() => setAdding(true)}>{t("settings.vault.masked.add")}</button>}>
      <SettingsRows>
        {adding && <div className="p-4"><AddWordForm bots={bots} onCancel={() => setAdding(false)} onAdded={async () => { setAdding(false); await load(); }} /></div>}
        {listing === null && !problem && <SettingsEmptyRow>{t("settings.vault.masked.loading")}</SettingsEmptyRow>}
        {problem && <ListProblem text={problem.text} onRetry={problem.retry ? retry : undefined} />}
        {empty && !adding && <SettingsEmptyRow>{t("settings.vault.masked.empty")}</SettingsEmptyRow>}
        {listing !== null && (listing.entries.length > 0 || scrubbers.length > 0) && (
          <ul className="divide-y-[0.5px] divide-(--settings-edge) px-4" data-masked-list>
            {listing.entries.map((entry) => <EntryRow key={entry.id} entry={entry} bots={bots} onChanged={() => removed(entry)} />)}
            {scrubbers.map(({ scrubber, label }) => <ScrubberRow key={scrubber.source} scrubber={scrubber} label={label} />)}
          </ul>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
