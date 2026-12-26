import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { ChevronDown, KeyRound, LockKeyhole, ShieldCheck, Trash2 } from "lucide-react";

import { loginHeldBackFor, loginUsableBy, normalizeLoginHost, type BitwardenSecretsStatus, type BitwardenStatus, type LoginBots, type LoginSummary, type OnePasswordItemRef, type OnePasswordStatus, type OnePasswordVault } from "../../shared/logins";
import type { LinkedSecret, VaultSecret } from "../../shared/vault";
import { t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import { addLogin, changeLogin, deleteLogin, disconnectOnePassword, grantOnePasswordItem, grantVault, refreshOnePassword } from "@/lib/logins";
import { relativeTime } from "@/lib/memory";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { changeSecret, deleteSecret, listVault } from "@/lib/vault";
import { useGithubSignIn } from "@/lib/github-sign-in";
import { failure } from "./MaskedWords";
import { Segmented } from "./bot-panel/rows";
import { LoginBotPicker, LoginForm } from "./LoginForm";
import { Card, LearnMore, SETTINGS_INPUT, SettingsEmptyRow, SettingsGroup, SettingsLinkRow, SettingsRows, Switch } from "./SettingsPrimitives";
import { useAdvancedMode } from "@/lib/interface-mode";
import { OnePasswordConnectDialog } from "./OnePasswordConnectDialog";
import { EnvImportForm, SecretForm } from "./VaultSecretForms";
import { BitwardenConnection } from "./BitwardenConnection";
import { BitwardenSecretsConnection } from "./BitwardenSecretsConnection";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useBotsApartFromTurns } from "@/state/apart-from-turns";

// Security: a row never shows a password or a secret, which no route returns. A saved value can only be replaced.

const SOURCE_KEYS = {
  card: "settings.logins.source.card",
  settings: "settings.logins.source.settings",
  "1password": "settings.logins.source.1password",
  bitwarden: "settings.logins.source.bitwarden",
  "bitwarden-secrets": "settings.logins.source.bitwardenSecrets",
  linked: "settings.logins.source.1password",
} as const;
/** A linked secret's line says which password manager it is in. */
const sourceKey = (secret: VaultSecret | LinkedSecret) =>
  secret.source === "linked" && (secret.provider === "bitwarden" || secret.provider === "bitwarden-secrets") ? SOURCE_KEYS[secret.provider] : SOURCE_KEYS[secret.source];

const ROW_BUTTON = "flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";

type Filter = "all" | "logins" | "secrets";
type Adding = "login" | "secret" | "env" | null;
type Row = { kind: "login"; key: string; login: LoginSummary } | { kind: "secret"; key: string; secret: VaultSecret | LinkedSecret };

const ADD_CHOICES = [["login", "settings.vault.addLogin"], ["secret", "settings.vault.addSecret"], ["env", "settings.vault.importEnv"]] as const;

function rowsOf(logins: LoginSummary[], secrets: Array<VaultSecret | LinkedSecret>, filter: Filter, query: string, botId?: string): Row[] {
  const q = query.trim().toLowerCase();
  const usable = (item: { bots: LoginBots }) => botId === undefined || loginUsableBy(item, botId);
  const rows: Row[] = [
    ...(filter === "secrets" ? [] : logins.filter(usable).map((login): Row => ({ kind: "login", key: [login.site, login.username, ...login.hosts].join(" "), login }))),
    ...(filter === "logins" ? [] : secrets.filter(usable).map((secret): Row => ({ kind: "secret", key: secret.name, secret }))),
  ];
  return rows.filter((row) => !q || row.key.toLowerCase().includes(q)).sort((a, b) => a.key.localeCompare(b.key));
}

/** Whether a bot's settings offer its Vault: the same people the Vault page shows anything to, on this server. */
export function useShowsBotVault(): boolean {
  const ownerOrAdmin = useOwnerOrAdmin(), team = useStoreSelector((s) => Boolean(s.config?.team));
  return window.ogb?.remoteClient?.active !== true && (ownerOrAdmin !== false || team);
}

/** With `botId`, one bot's view: only what that bot may use, and anything added starts kept to it. */
export function VaultSettings({ botId, revision, onChange }: { botId?: string; revision?: number; onChange?: () => void } = {}) {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), allBots = useBotsApartFromTurns(), dispatch = useStoreDispatch();
  const ownerOrAdmin = useOwnerOrAdmin();
  const member = ownerOrAdmin === false && Boolean(state.config?.team);
  const bots = allBots.map((bot) => ({ id: bot.id, name: bot.name }));
  const scopedBots: LoginBots | undefined = botId ? [botId] : undefined;
  const newItemBots: LoginBots = scopedBots ?? "all";
  const [logins, setLogins] = useState<LoginSummary[] | null>(null);
  const [secrets, setSecrets] = useState<Array<VaultSecret | LinkedSecret>>([]);
  const [onePassword, setOnePassword] = useState<OnePasswordStatus>({ connected: false });
  const [bitwarden, setBitwarden] = useState<BitwardenStatus | null>(null);
  const [bitwardenSecrets, setBitwardenSecrets] = useState<BitwardenSecretsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [menu, setMenu] = useState(false);
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState<Adding>(null);
  const [site, setSite] = useState("");
  const [addBots, setAddBots] = useState<LoginBots>(newItemBots);
  const [addExact, setAddExact] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [editBots, setEditBots] = useState<LoginBots>("all");
  const [editExact, setEditExact] = useState(false);
  const [editSite, setEditSite] = useState("");
  const [removeTotp, setRemoveTotp] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [keysOff, setKeysOff] = useState<string[]>([]);
  // `refreshed` is false until a list fetched after the save arrives: until then the save's own answer is all there is to go on.
  const [stillMasked, setStillMasked] = useState<{ id: string; refreshed: boolean } | null>(null);

  const generation = useRef(0);
  const load = async (changed = true) => {
    if (changed) onChange?.();
    const request = ++generation.current;
    try {
      const answer = await listVault();
      if (request !== generation.current) return;
      setLogins(answer.logins ?? []);
      setSecrets(answer.secrets ?? []);
      setOnePassword(answer.onePassword ?? { connected: false });
      setBitwarden(answer.bitwarden ?? null);
      setBitwardenSecrets(answer.bitwardenSecrets ?? null);
      setStillMasked(note => note && { ...note, refreshed: true });
      setError(null);
    }
    catch (cause) { if (request === generation.current) setError(cause instanceof Error && cause.message ? cause.message : t("settings.vault.loadError")); }
  };
  useEffect(() => { if (ownerOrAdmin || member) void load(false); return () => { generation.current++; }; }, [ownerOrAdmin, member, revision]);

  if (ownerOrAdmin === false && !member) {
    return <Card title={t("settings.vault.title")} subtitle={t("settings.vault.adminOnly")} />;
  }

  const botNames = (value: LoginBots) => {
    if (value === "all") return t("settings.logins.allBots");
    const names = value.flatMap((id) => bots.find((bot) => bot.id === id)?.name ?? []);
    return names.length ? names.join(", ") : t("settings.logins.noBots");
  };
  const used = (at: number | undefined) => at ? t("settings.logins.used", { when: relativeTime(at) }) : t("settings.logins.neverUsed");
  const startEdit = (id: string, login?: LoginSummary) => {
    setAdding(null);
    setDeleting(null);
    setRemoveTotp(false);
    setStillMasked(null);
    if (login) { setEditBots(login.bots); setEditExact(login.exactHost); setEditSite(login.hosts[0] ?? login.site); }
    setEditing(id);
  };
  const startAdding = (kind: Adding) => {
    setMenu(false);
    setEditing(null);
    setDeleting(null);
    setStillMasked(null);
    setAdding(kind);
  };
  const remove = async (id: string, kind: "login" | "secret") => {
    if (deleting !== id) { setDeleting(id); return; }
    setBusy(true);
    setKeysOff([]);
    try {
      if (kind === "login") await deleteLogin(id);
      else setKeysOff(await deleteSecret(id));
      setDeleting(null);
      await load();
    }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : t("settings.logins.deleteError")); }
    finally { setBusy(false); }
  };
  const rowButtons = (id: string, kind: "login" | "secret", name: string, onChange: () => void) => (
    <div className="flex shrink-0 gap-1">
      {!member && <button type="button" className={ROW_BUTTON} disabled={busy} onClick={onChange}
        aria-label={kind === "login" ? t("settings.logins.changeFor", { site: name }) : t("settings.vault.secret.changeFor", { name })}>{t("settings.logins.change")}</button>}
      <button type="button" className={ROW_BUTTON} disabled={busy} onClick={() => void remove(id, kind)}
        aria-label={deleting === id ? t("settings.logins.deleteConfirm") : kind === "login" ? t("settings.logins.deleteFor", { site: name }) : t("settings.vault.secret.deleteFor", { name })}>
        <Trash2 size={13} />{deleting === id ? t("settings.logins.deleteConfirm") : t("settings.logins.delete")}
      </button>
    </div>
  );
  /** A 1Password item without bots of its own follows its vault: say so, since changing the vault changes it. */
  const whoLine = (value: LoginBots, item?: OnePasswordItemRef) =>
    item && !item.ownBots ? t("settings.logins.onePassword.vaultChoice", { who: botNames(value) }) : botNames(value);
  const itemButton = (id: string, name: string) => !member && editing !== id && (
    <button type="button" className={ROW_BUTTON} disabled={busy} onClick={() => startEdit(id)}
      aria-label={t("settings.logins.onePassword.changeItem", { name })}>{t("settings.logins.change")}</button>
  );
  const itemEditor = (item: OnePasswordItemRef, value: LoginBots) => (
    <OnePasswordItemAccess item={item} value={value} bots={bots} onCancel={() => setEditing(null)}
      onSaved={async () => { setEditing(null); await load(); }} />
  );
  const rows = rowsOf(logins ?? [], secrets, filter, query, botId);
  const empty = logins !== null && rowsOf(logins, secrets, "all", "", botId).length === 0;

  const loginRow = (login: LoginSummary) => (
    <li key={login.id} className="flex flex-col gap-2 py-2.5" data-login-row={login.site}>
      <div className="flex min-w-0 items-start gap-2">
        <LockKeyhole size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-ink-tertiary" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span dir="ltr" className="truncate text-[13px] font-medium text-ink" title={login.site}>{login.site}</span>
            {login.hasTotp && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-ink/[0.07] px-1.5 text-[11px] text-ink-secondary">
                <ShieldCheck size={11} aria-hidden="true" />{t("settings.logins.twoFactor")}
              </span>
            )}
          </div>
          <div dir="auto" className="truncate text-[12px] text-ink-secondary">{login.username || t("settings.logins.noUsername")}</div>
          {signInHostsLine(login) && <div dir="ltr" className="truncate text-[12px] text-ink-tertiary" data-login-hosts>{signInHostsLine(login)}</div>}
          <div className="mt-0.5 text-[12px] leading-snug text-ink-tertiary">
            {[t(SOURCE_KEYS[login.source]), whoLine(login.bots, login.onePassword), used(login.lastUsedAt)].join(" · ")}
          </div>
          {loginHeldBackFor(login, allBots).length > 0 && (
            <div className="mt-0.5 text-[12px] leading-snug text-warning" data-login-held-back>
              {t("settings.logins.sharedBrowser", { bots: botNames(loginHeldBackFor(login, allBots)) })}
            </div>
          )}
        </div>
        {login.source !== "1password" && login.source !== "bitwarden" && login.source !== "bitwarden-secrets" && rowButtons(login.id, "login", login.site, () => startEdit(login.id, login))}
        {login.onePassword && itemButton(login.id, login.site)}
      </div>
      {editing === login.id && login.onePassword && itemEditor(login.onePassword, login.bots)}
      {editing === login.id && !login.onePassword && (
        <div className="ms-6 rounded-lg bg-inset/60 p-3">
          <LoginForm site={{ value: editSite, onChange: setEditSite }} username={false} replacing submitLabel={t("settings.logins.saveChange")} autoFocus
            onCancel={() => setEditing(null)}
            onSubmit={async (fields) => {
              const host = normalizeLoginHost(editSite);
              await changeLogin(login.id, { ...(host && login.hosts.includes(host) ? {} : { site: editSite }), password: fields.password, totp: fields.totp, removeTotp, bots: editBots, ...(editExact === login.exactHost ? {} : { exactHost: editExact }) });
              setEditing(null);
              await load();
            }}>
            {login.hasTotp && (
              <label className="flex items-center gap-2 text-[13px] text-ink">
                <input type="checkbox" checked={removeTotp} onChange={(event) => setRemoveTotp(event.target.checked)} />
                {t("settings.logins.removeTotp")}
              </label>
            )}
            <ExactHostChoice checked={editExact} onChange={setEditExact}
              label={t("settings.logins.exactHostFor", { hosts: login.hosts.join(", "), site: login.site })} />
            <LoginBotPicker value={editBots} onChange={setEditBots} bots={bots} />
          </LoginForm>
        </div>
      )}
    </li>
  );

  const secretRow = (secret: VaultSecret | LinkedSecret) => (
    <li key={secret.id} className="flex flex-col gap-2 py-2.5" data-secret-row={secret.name}>
      <div className="flex min-w-0 items-start gap-2">
        <KeyRound size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-ink-tertiary" />
        <div className="min-w-0 flex-1">
          <div dir="auto" className="truncate text-[13px] font-medium text-ink" title={secret.name}>{secret.name}</div>
          <div className="mt-0.5 text-[12px] leading-snug text-ink-tertiary">
            {[t(sourceKey(secret)), whoLine(secret.bots, secret.source === "linked" ? secret.onePassword : undefined), used(secret.lastUsedAt)].join(" · ")}
          </div>
        </div>
        {secret.source !== "linked" && rowButtons(secret.id, "secret", secret.name, () => startEdit(secret.id))}
        {secret.source === "linked" && secret.onePassword && itemButton(secret.id, secret.name)}
      </div>
      {secret.source !== "linked" && !member && <MaskInChat secret={secret} disabled={busy} onChanged={async updated => {
        setSecrets(rows => rows.map(row => row.id === updated.id ? updated : row));
        await load();
      }} />}
      {editing === secret.id && secret.source === "linked" && secret.onePassword && itemEditor(secret.onePassword, secret.bots)}
      {editing === secret.id && secret.source !== "linked" && (
        <div className="ms-6 rounded-lg bg-inset/60 p-3">
          <SecretFormWithLogin secret={secret} bots={bots} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await load(); }} />
        </div>
      )}
    </li>
  );

  return (
    <div className="flex flex-col gap-6" aria-busy={logins === null || busy} data-vault>
      <SettingsGroup label={t("settings.vault.saved")} block="saved-list"
        description={member ? t("settings.vault.memberSubtitle") : state.config?.cloudHome === true && !state.config.team ? <span data-logins-cloud-own>{t("settings.logins.cloudOwn")}</span> : undefined}
        actions={member ? undefined : <div className="relative">
          <button type="button" className="ui-button gap-1" disabled={logins === null} aria-expanded={menu} onClick={() => setMenu(!menu)}
            onKeyDown={(event) => { if (event.key === "Escape") setMenu(false); }}>
            {t("settings.vault.add")}<ChevronDown size={12} aria-hidden="true" />
          </button>
          {menu && (
            <div className="popover-surface absolute end-0 top-full z-10 mt-1 flex min-w-[11rem] flex-col rounded-[12px] p-1" data-vault-add data-look="popover">
              {ADD_CHOICES.map(([kind, key]) => (
                <button key={kind} type="button" className="h-8 rounded-lg px-2 text-start text-[14px] leading-5 text-ink hover:bg-menu-hover" onClick={() => startAdding(kind)}>{t(key)}</button>
              ))}
            </div>
          )}
        </div>}
        footnote={member ? undefined : <>{t("settings.vault.limitsShort")}{" "}<LearnMore onClick={() => setMore((open) => !open)} />{more && <span className="mt-1 block">{t("settings.logins.limits")}</span>}</>}>
        {!empty && (
          <div className="flex flex-wrap items-center gap-3 px-4">
            {!member && <Segmented label={t("settings.vault.filter")} attr="data-vault-filter" value={filter} onChange={setFilter}
              options={[{ value: "all", label: t("settings.vault.filter.all") }, { value: "logins", label: t("settings.vault.filter.logins") }, { value: "secrets", label: t("settings.vault.filter.secrets") }]} />}
            <input data-vault-search type="text" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" spellCheck={false}
              placeholder={t("settings.vault.search")} aria-label={t("settings.vault.search")} className={`${SETTINGS_INPUT} ms-auto h-7 max-w-[200px]`} />
          </div>
        )}
        <SettingsRows>
          {adding === "login" && (
            <div className="p-4">
              <LoginForm site={{ value: site, onChange: setSite }} submitLabel={t("settings.logins.save")} autoFocus
                onCancel={() => setAdding(null)}
                onSubmit={async (fields) => {
                  await addLogin(site, fields, scopedBots ?? addBots, addExact);
                  setAdding(null);
                  setSite("");
                  setAddBots(newItemBots);
                  setAddExact(false);
                  await load();
                }}>
                <ExactHostChoice checked={addExact} onChange={setAddExact} label={t("settings.logins.exactHost")} />
                {!scopedBots && <LoginBotPicker value={addBots} onChange={setAddBots} bots={bots} />}
              </LoginForm>
            </div>
          )}
          {adding === "secret" && <div className="p-4"><SecretFormWithLogin bots={bots} fixedBots={scopedBots} onCancel={() => setAdding(null)}
            onSaved={async (saved) => { setAdding(null); setStillMasked(saved.stillMaskedId === null ? null : { id: saved.stillMaskedId, refreshed: false }); await load(); }} /></div>}
          {adding === "env" && <div className="p-4"><EnvImportForm bots={bots} fixedBots={scopedBots} onCancel={() => setAdding(null)} onSaved={load} /></div>}
          {logins === null && !error && <SettingsEmptyRow>{t("settings.vault.loading")}</SettingsEmptyRow>}
          {empty && !adding && <SettingsEmptyRow>{t(botId ? "botSettings.vault.empty" : member ? "settings.vault.memberEmpty" : "settings.vault.emptyShort")}</SettingsEmptyRow>}
          {!empty && logins !== null && rows.length === 0 && <div data-vault-none className="contents"><SettingsEmptyRow>{t("settings.vault.noMatch")}</SettingsEmptyRow></div>}
          {rows.length > 0 && (
            <ul className="divide-y-[0.5px] divide-(--settings-edge) px-4" data-logins-list>
              {rows.map((row) => row.kind === "login" ? loginRow(row.login) : secretRow(row.secret))}
            </ul>
          )}
        </SettingsRows>
        {stillMasked && (!stillMasked.refreshed || secrets.some(row => row.source !== "linked" && row.id === stillMasked.id && row.masked !== false)) && <p role="status" className="px-4 text-[12px] leading-4 text-warning" data-vault-still-masked>{t("settings.vault.secret.stillMasked")}</p>}
        {keysOff.length > 0 && <p role="status" className="px-4 text-[12px] leading-4 text-warning" data-vault-keys-off>{t("settings.vault.secret.keyOff", { servers: keysOff.join(", ") })}</p>}
        {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
      </SettingsGroup>
      {botId && <SettingsRows>
        <div data-vault-open-all className="contents">
          <SettingsLinkRow title={t("botSettings.vault.openAll")} subtitle={t("botSettings.vault.openAllHint")} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "vault" })} />
        </div>
      </SettingsRows>}
      {!member && !botId && <SettingsGroup label={t("settings.vault.elsewhere")} block="vault-more">
        <SettingsRows>
          <div data-vault-keys className="contents">
            <SettingsLinkRow title={t("settings.vault.keys.title")} subtitle={t("settings.vault.keys.hintShort", { app: productName() })} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "connections" })} />
          </div>
          <OnePasswordConnection status={onePassword} disabled={logins === null} bots={bots} botNames={botNames} team={Boolean(state.config?.team)}
            onChange={async (next) => { setOnePassword(next); await load(); }} />
          {bitwarden && <BitwardenConnection status={bitwarden} disabled={logins === null} team={Boolean(state.config?.team)}
            onChange={async (next) => { setBitwarden(next); await load(); }} />}
          {bitwardenSecrets && <BitwardenSecretsConnection status={bitwardenSecrets} disabled={logins === null} team={Boolean(state.config?.team)}
            onChange={async (next) => { setBitwardenSecrets(next); await load(); }} />}
        </SettingsRows>
      </SettingsGroup>}
    </div>
  );
}

/** Mounted only while a secret form is open, so showing the Vault alone never asks for the GitHub sign-in. */
function SecretFormWithLogin(props: Omit<ComponentProps<typeof SecretForm>, "githubLogin">) {
  const github = useGithubSignIn();
  if (github.phase === "loading") return <p role="status">{t("settings.vault.masked.loading")}</p>;
  return <SecretForm {...props} githubLogin={github.status?.state === "signed-in" ? github.status.login : undefined} />;
}

/** Shows the server's masking, never a guess: a refused change leaves the switch where the server has it. */
function MaskInChat({ secret, disabled, onChanged }: { secret: VaultSecret; disabled: boolean; onChanged: (confirmed: VaultSecret) => Promise<void> }) {
  const masked = secret.masked !== false;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hintId = useId();
  const change = async () => {
    setBusy(true);
    setError(null);
    try { await onChanged(await changeSecret(secret.id, { masked: !masked })); }
    catch (cause) { setError(failure(cause, "settings.vault.secret.maskError")); }
    finally { setBusy(false); }
  };
  return (
    <div className="ms-[22px] flex flex-col gap-1" data-secret-mask>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] leading-[18px] text-ink">{t("settings.vault.secret.mask")}</div>
          <p id={hintId} className="text-[12px] leading-4 text-ink-tertiary">{t("settings.vault.secret.maskHint")}</p>
        </div>
        <Switch compact checked={masked} disabled={disabled || busy} onClick={() => void change()} className="mt-0.5"
          aria-label={t("settings.vault.secret.maskFor", { name: secret.name })} aria-describedby={hintId} />
      </div>
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
    </div>
  );
}

/** Where a login signs in beyond its site's own pages, or that it is kept to those hosts. */
function signInHostsLine(login: LoginSummary): string | null {
  if (login.exactHost) return t("settings.logins.onlyOn", { hosts: login.hosts.join(", ") });
  const elsewhere = login.hosts.filter((host) => host !== login.site);
  return elsewhere.length ? t("settings.logins.signsInOn", { hosts: elsewhere.join(", ") }) : null;
}

function ExactHostChoice({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: string }) {
  return (
    <label className="flex items-start gap-2 text-[13px] leading-snug text-ink">
      <input type="checkbox" name="exactHost" className="mt-[2px]" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

/** Which bots may use one 1Password item, ahead of its vault's choice; "Use the vault's choice" hands it back. */
function OnePasswordItemAccess({ item, value: initial, bots, onCancel, onSaved }: {
  item: OnePasswordItemRef;
  value: LoginBots;
  bots: ReadonlyArray<{ id: string; name: string }>;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const [value, setValue] = useState<LoginBots>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (next: LoginBots | null) => {
    setBusy(true);
    setError(null);
    try { await grantOnePasswordItem(item.item, next); await onSaved(); }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : t("settings.logins.onePassword.error")); }
    finally { setBusy(false); }
  };
  return (
    <div className="ms-6 flex flex-col gap-2 rounded-lg bg-inset/60 p-3" data-onepassword-item={item.item}>
      <LoginBotPicker value={value} onChange={setValue} bots={bots} disabled={busy} />
      <p className="text-[12px] text-ink-tertiary">{t("settings.logins.onePassword.itemNote")}</p>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {item.ownBots && (
          <button type="button" className="ui-button ui-button-md" disabled={busy} onClick={() => void save(null)}>{t("settings.logins.onePassword.useVaultChoice")}</button>
        )}
        <button type="button" className="ui-button ui-button-md" disabled={busy} onClick={onCancel}>{t("logins.cancel")}</button>
        <button type="button" className="ui-button ui-button-md ui-button-primary" disabled={busy} onClick={() => void save(value)}>{t("settings.logins.saveChange")}</button>
      </div>
    </div>
  );
}

function VaultAccess({ vault, bots, botNames, disabled, onChange }: {
  vault: OnePasswordVault;
  bots: ReadonlyArray<{ id: string; name: string }>;
  botNames: (value: LoginBots) => string;
  disabled: boolean;
  onChange: (status: OnePasswordStatus) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<LoginBots>(vault.bots);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try { await onChange(await grantVault(vault.id, value)); setEditing(false); }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : t("settings.logins.onePassword.error")); }
    finally { setBusy(false); }
  };
  return (
    <li className="flex flex-col gap-2 py-2" data-vault={vault.title}>
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-ink">{vault.title}</div>
          <div className="text-[12px] text-ink-tertiary">{t("settings.logins.onePassword.vaultUse", { count: String(vault.items), who: botNames(vault.bots) })}</div>
        </div>
        {!editing && (
          <button type="button" className={ROW_BUTTON} disabled={disabled || busy} onClick={() => { setValue(vault.bots); setEditing(true); }}
            aria-label={t("settings.logins.onePassword.changeVault", { vault: vault.title })}>{t("settings.logins.change")}</button>
        )}
      </div>
      {editing && (
        <div className="flex flex-col gap-2 rounded-lg bg-inset/60 p-3">
          <LoginBotPicker value={value} onChange={setValue} bots={bots} disabled={busy} />
          {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="ui-button ui-button-md" disabled={busy} onClick={() => setEditing(false)}>{t("logins.cancel")}</button>
            <button type="button" className="ui-button ui-button-md ui-button-primary" disabled={busy} onClick={() => void save()}>{t("settings.logins.saveChange")}</button>
          </div>
        </div>
      )}
    </li>
  );
}

/** `team`: on a Team Cloud an admin connects it for the whole team, and the row says how to keep that narrow. */
function OnePasswordConnection({ status, disabled, bots, botNames, team, onChange }: {
  status: OnePasswordStatus;
  disabled: boolean;
  team: boolean;
  bots: ReadonlyArray<{ id: string; name: string }>;
  botNames: (value: LoginBots) => string;
  onChange: (status: OnePasswordStatus) => Promise<void>;
}) {
  const advanced = useAdvancedMode();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"refresh" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (kind: NonNullable<typeof busy>, work: () => Promise<OnePasswordStatus>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try { await onChange(await work()); }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : t("settings.logins.onePassword.error")); }
    finally { setBusy(null); }
  };
  return (
    <section className="flex flex-col gap-2 px-4 py-3" aria-label={t("settings.vault.manager")} data-onepassword>
      <div className="flex items-center gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[14px] leading-5 text-ink">{t("settings.vault.connectManager")}</span>
          <span className="text-[13px] leading-[18px] text-ink-secondary">{status.connected
            ? t("settings.logins.onePassword.connected", { vaults: (status.vaults ?? []).map((vault) => vault.title).join(", ") || "—", count: String(status.items ?? 0) })
            : t("settings.vault.managerLine")}</span>
        </div>
        {status.connected ? <>
          <button type="button" className="settings-quiet cursor-pointer" disabled={disabled || busy !== null} onClick={() => void run("refresh", refreshOnePassword)}>{t("settings.logins.onePassword.refresh")}</button>
          <button type="button" className="ui-button" disabled={disabled || busy !== null} onClick={() => void run("disconnect", disconnectOnePassword)}>{t("settings.logins.onePassword.disconnect")}</button>
        </> : <button type="button" className="ui-button" disabled={disabled} onClick={() => setOpen(true)}>{t("settings.logins.onePassword.connect")}</button>}
      </div>
      {team && <p className="text-[12px] leading-4 text-ink-tertiary" data-onepassword-team>{t("settings.logins.onePassword.team")}</p>}
      {status.connected && status.error && <p role="alert" className="text-[12px] leading-4 text-danger">{status.error}</p>}
      {advanced && status.connected && !!status.vaults?.length && (
        <ul className="divide-y-[0.5px] divide-(--settings-edge)" aria-label={t("settings.logins.onePassword.vaults")}>
          {status.vaults.map((vault) => <VaultAccess key={vault.id} vault={vault} bots={bots} botNames={botNames} disabled={disabled} onChange={onChange} />)}
        </ul>
      )}
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      {open && !status.connected && <OnePasswordConnectDialog team={team} disabled={disabled} onClose={() => setOpen(false)} onConnected={onChange} />}
    </section>
  );
}
