import { useState, type FormEvent, type ReactNode } from "react";
import { Loader2, LockKeyhole } from "lucide-react";

import type { LoginBots } from "../../shared/logins";
import { VAULT_SECRET_NAME_MAX, type VaultSecret } from "../../shared/vault";
import { t } from "@/lib/i18n";
import { addSecret, changeSecret, importEnv, parseEnv } from "@/lib/vault";
import { LoginBotPicker } from "./LoginForm";

// Security: what was typed is dropped once saved, and a saved value is never shown: it can only be replaced.

const FIELD = "w-full min-w-0 rounded-lg border border-hairline/60 bg-inset px-3 py-1.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent disabled:opacity-60";
const LABEL = "flex flex-col gap-1 text-[12px] font-medium text-ink-secondary";

type Bots = ReadonlyArray<{ id: string; name: string }>;

function Shell({ onSubmit, onCancel, pending, error, submitLabel, children, form, actions }: {
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  pending: boolean;
  error: string | null;
  submitLabel: string;
  children: ReactNode;
  form: string;
  actions?: ReactNode;
}) {
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2.5" aria-busy={pending} {...{ [`data-${form}`]: "" }}>
      {children}
      <p className="flex items-start gap-1 text-[12px] leading-snug text-ink-tertiary">
        <LockKeyhole size={11} aria-hidden="true" className="mt-[3px] shrink-0" /> {t("settings.vault.secret.private")}
      </p>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={pending} className="ui-button ui-button-md">{t("logins.cancel")}</button>
        {actions ?? (
          <button type="submit" disabled={pending} className="ui-button ui-button-md ui-button-primary inline-flex items-center gap-1.5">
            {pending && <Loader2 size={13} className="animate-spin" />}{submitLabel}
          </button>
        )}
      </div>
    </form>
  );
}

const SHORT_VALUE = 8;

type MaskWarning = "login" | "short";
type SaveAs = "masked" | "plain";
/** `stillMasked`: saved, but the server refused to stop masking it. */
export type SavedSecret = { stillMasked: boolean };
const SAVED: SavedSecret = { stillMasked: false };

/** Why masking this value would also hide ordinary chat text, if it would. */
function maskWarning(value: string, githubLogin: string | undefined): MaskWarning | null {
  const typed = value.trim().toLowerCase();
  if (!typed) return null;
  if (githubLogin?.trim() && typed === githubLogin.trim().toLowerCase()) return "login";
  return typed.length < SHORT_VALUE ? "short" : null;
}

/** The POST takes no `masked`, so a plain secret is saved masked first: if the PATCH is refused, masked is the safe side. */
async function addPlain(name: string, value: string, bots: LoginBots): Promise<SavedSecret> {
  const added = await addSecret(name, value, bots);
  try {
    await changeSecret(added.id, { masked: false });
    return SAVED;
  } catch {
    return { stillMasked: true };
  }
}

/** Adds a secret, or changes one: its name, its value (empty keeps the saved one) and who may use it. `githubLogin`, the
 * signed-in GitHub account, is warned about before it is saved as a masked value. */
export function SecretForm({ secret, bots, fixedBots, githubLogin, onCancel, onSaved }: {
  secret?: VaultSecret;
  bots: Bots;
  fixedBots?: LoginBots;
  githubLogin?: string;
  onCancel: () => void;
  onSaved: (saved: SavedSecret) => Promise<void>;
}) {
  const lockedBots = secret ? undefined : fixedBots;
  const [name, setName] = useState(secret?.name ?? "");
  const [value, setValue] = useState("");
  const [who, setWho] = useState<LoginBots>(secret?.bots ?? lockedBots ?? "all");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<MaskWarning | null>(null);
  const [chosen, setChosen] = useState<SaveAs | null>(null);
  const write = async (saveAs: SaveAs): Promise<SavedSecret> => {
    if (secret) {
      await changeSecret(secret.id, { ...(name.trim() !== secret.name ? { name: name.trim() } : {}), value, bots: who, ...(saveAs === "plain" ? { masked: false } : {}) });
      return SAVED;
    }
    if (saveAs === "plain") return await addPlain(name.trim(), value, lockedBots ?? who);
    await addSecret(name.trim(), value, lockedBots ?? who);
    return SAVED;
  };
  const save = async (saveAs: SaveAs) => {
    if (pending) return;
    setWarning(null);
    setPending(true);
    setError(null);
    try {
      const saved = await write(saveAs);
      setValue("");
      await onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t("settings.vault.secret.saveError"));
    } finally {
      setPending(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const reason = chosen === null && secret?.masked !== false ? maskWarning(value, githubLogin) : null;
    if (reason) setWarning(reason);
    else void save(chosen ?? "masked");
  };
  const choose = (saveAs: SaveAs) => {
    setChosen(saveAs);
    void save(saveAs);
  };
  const choices = warning ? <>
    <button type="button" disabled={pending} className="ui-button ui-button-md" onClick={() => choose("masked")}>{t("settings.vault.secret.saveAnyway")}</button>
    <button type="button" disabled={pending} className="ui-button ui-button-md ui-button-primary" onClick={() => choose("plain")}>{t("settings.vault.secret.saveNotSecret")}</button>
  </> : undefined;
  return (
    <Shell form="secret-form" onSubmit={submit} onCancel={onCancel} pending={pending} error={error} actions={choices}
      submitLabel={t(secret ? "settings.logins.saveChange" : "settings.vault.secret.save")}>
      <label className={LABEL}>
        {t("settings.vault.secret.name")}
        <input name="secretName" type="text" autoComplete="off" spellCheck={false} required maxLength={VAULT_SECRET_NAME_MAX} value={name} autoFocus
          placeholder={t("settings.vault.secret.namePlaceholder")} onChange={(event) => { setName(event.target.value); setWarning(null); setChosen(null); }} disabled={pending} className={FIELD} />
        <span className="text-[12px] font-normal leading-snug text-ink-tertiary">{t("settings.vault.secret.nameHint")}</span>
      </label>
      <label className={LABEL}>
        {t(secret ? "settings.vault.secret.valueKeep" : "settings.vault.secret.value")}
        <input name="secretValue" type="password" autoComplete="new-password" spellCheck={false} required={!secret} value={value} placeholder="••••••••"
          onChange={(event) => { setValue(event.target.value); setWarning(null); setChosen(null); }} disabled={pending} className={FIELD} />
      </label>
      {!lockedBots && <LoginBotPicker value={who} onChange={setWho} bots={bots} disabled={pending} />}
      {warning && (
        <div role="alert" className="flex flex-col gap-0.5 text-[12px] leading-4 text-warning" data-secret-mask-warning>
          <p>{t("settings.vault.secret.maskWarning")}</p>
          <p>{t(warning === "login" ? "settings.vault.secret.maskWarningLogin" : "settings.vault.secret.maskWarningShort")}</p>
        </div>
      )}
    </Shell>
  );
}

/** A pasted .env file: each NAME=value line becomes a secret named NAME. */
export function EnvImportForm({ bots, fixedBots, onCancel, onSaved }: { bots: Bots; fixedBots?: LoginBots; onCancel: () => void; onSaved: () => Promise<void> }) {
  const [text, setText] = useState("");
  const [who, setWho] = useState<LoginBots>(fixedBots ?? "all");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const lines = parseEnv(text);
    if (!lines.length) { setError(t("settings.vault.env.none")); return; }
    setPending(true);
    setError(null);
    setDone(null);
    try {
      setDone(await importEnv(lines, fixedBots ?? who));
      setText("");
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t("settings.vault.secret.saveError"));
    } finally {
      setPending(false);
      await onSaved().catch(() => {});
    }
  };
  return (
    <Shell form="env-form" onSubmit={(event) => void submit(event)} onCancel={onCancel} pending={pending} error={error} submitLabel={t("settings.vault.env.submit")}>
      <label className={LABEL}>
        {t("settings.vault.env.label")}
        <textarea name="envText" rows={5} autoComplete="off" spellCheck={false} autoFocus value={text} onChange={(event) => setText(event.target.value)}
          disabled={pending} placeholder="STRIPE_SECRET_KEY=…" dir="ltr" className={`${FIELD} font-mono`} />
        <span className="text-[12px] font-normal leading-snug text-ink-tertiary">{t("settings.vault.env.hint")}</span>
      </label>
      {!fixedBots && <LoginBotPicker value={who} onChange={setWho} bots={bots} disabled={pending} />}
      {done !== null && <p role="status" className="text-[12px] text-ink-secondary">{t("settings.vault.env.done", { count: String(done) })}</p>}
    </Shell>
  );
}
