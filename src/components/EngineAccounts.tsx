import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { blockedReasonText } from "./PaidPlanNotice";
import { Check, Loader2, MoreHorizontal, Plus } from "lucide-react";
import { api, type InstanceInfo } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useShowInstances } from "@/state/use-show-instances";
import { t } from "@/lib/i18n";
import { localizedEngineCliReason } from "@/lib/engine-cli-reason";
import { engineDisplayName } from "@/lib/engine-name";
import { cn } from "@/lib/cn";
import type { LocaleKey } from "@/locales";
import { ConfirmDialog } from "./ConfirmDialog";
import { ClaudeRenewal, ClaudeSignIn, ClaudeSignInFacts } from "./ClaudeSignIn";
import { claudeSignedInText } from "@/lib/claude-sign-in";
import { DeviceSignIn, deviceSignInProvider } from "./DeviceSignIn";
import { ChatGptPlanStatus } from "./ChatGptPlanStatus";
import { EngineCard, engineReady, providerName, type EngineCardSummary } from "./EngineLibrary";
import { AntigravitySignIn, EngineSetup, EngineWarningNotice } from "./EngineSetup";
import { EngineUpdate } from "./CliUpdates";
import { AntigravityFreeSpace } from "./AntigravityFreeSpace";
import { AntigravityOwnCli } from "./AntigravityOwnCli";
import { MENU_SHEET } from "./menu-recipe";

/** Providers whose accounts are listed together on one card, each signed in on its own. */
export type AccountGroup = "claude" | "chatgpt" | "antigravity";

export function accountGroupOf(instance: InstanceInfo): AccountGroup | null {
  if (instance.readOnly || instance.trialCredit || instance.access === "custom" || instance.access === "api") return null;
  if (instance.driverKind === "claudeAgent") return "claude";
  if (instance.driverKind === "antigravityAgent") return "antigravity";
  const method = instance.authentication?.method;
  return instance.snapshot.chatgptPlan === true || ((method === "device-code" || method === "browser-pkce") && deviceSignInProvider(instance.driverKind) === "codex")
    ? "chatgpt" : null;
}

type AccountState = "signedIn" | "signedOut" | "unknown" | "unavailable";

function accountState(instance: InstanceInfo): AccountState {
  if (instance.snapshot.state !== "available") return "unavailable";
  return instance.snapshot.authenticated === true ? "signedIn" : instance.snapshot.authenticated === false ? "signedOut" : "unknown";
}

const COPY: Record<AccountGroup, Record<"title" | "add" | "removeBody", LocaleKey>> = {
  claude: { title: "accounts.claude", add: "accounts.addClaude", removeBody: "accounts.removeBodyClaude" },
  chatgpt: { title: "accounts.chatgpt", add: "accounts.addChatgpt", removeBody: "accounts.removeBodyChatgpt" },
  antigravity: { title: "accounts.antigravity", add: "engineSetup.antigravity.addAccount", removeBody: "accounts.removeBodyAntigravity" },
};

export function accountGroupTitle(group: AccountGroup): string {
  return t(COPY[group].title);
}

/** What an account's menu offers. Only accounts added here can be removed; each provider's first account stays, and
 * ChatGPT's built-in rows (Codex, ChatGPT plan) can be hidden instead. A Claude account signed in at the computer offers
 * no sign-in calls, yet still signs out; one signed in by a key or a token from its environment has nothing to sign out. */
export function accountActions(group: AccountGroup, instance: InstanceInfo): { signOut: boolean; remove: boolean; hide: boolean } {
  const remove = group === "claude" ? instance.instanceId !== "claude" && instance.claudeAccount?.isDefault !== true : instance.instanceId.startsWith(`${group}-`);
  const method = instance.snapshot.account?.method;
  const signsOut = group === "claude" ? instance.authentication?.signOut !== false && method !== "token" : instance.authentication?.signOut === true;
  return {
    signOut: accountState(instance) === "signedIn" && signsOut && method !== "api-key",
    remove,
    hide: group === "chatgpt" && !remove,
  };
}

export function signOutBody(instance: InstanceInfo): string {
  return instance.snapshot.account?.source === "computer" ? t("accounts.signOutComputerBody", { name: engineDisplayName(instance) }) : t("accounts.signOutBody");
}

/** Ready while any account can run a turn: the same rule a single provider card uses. */
export function accountsReady(accounts: InstanceInfo[]): boolean {
  return accounts.some(engineReady);
}

function summaryFor(group: AccountGroup, accounts: InstanceInfo[]): EngineCardSummary {
  const signedIn = accounts.filter((instance) => accountState(instance) === "signedIn");
  const ready = accountsReady(accounts);
  const installed = accounts.some((instance) => instance.snapshot.state === "available");
  const subtitle = accounts.length > 1
    ? t("accounts.count", { count: String(accounts.length), signedIn: String(signedIn.length) })
    : signedIn[0]?.snapshot.account?.email ?? providerName(accounts[0]!);
  return {
    title: accountGroupTitle(group),
    subtitle,
    ready,
    status: ready ? t("onboarding.engines.ready") : installed ? t("model.signInRequired") : t("onboarding.engines.needsSetup"),
    action: ready ? t("engines.library.manage") : installed ? t("accounts.signIn") : t("engines.library.setup"),
  };
}

function AccountMenu({ group, instance, signingIn, onRename }: { group: AccountGroup; instance: InstanceInfo; signingIn: boolean; onRename: () => void }) {
  const usedBy = useStoreSelector((state) => state.bots.filter((bot) => bot.modelSelection.instanceId === instance.instanceId || bot.fallback?.some((backup) => backup.instanceId === instance.instanceId)).length);
  const showInstances = useShowInstances();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"signOut" | "remove" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { signOut: canSignOut, remove: canRemove, hide: canHide } = accountActions(group, instance);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const run = async (action: "signOut" | "remove" | "hide") => {
    setConfirm(null);
    setBusy(true);
    setError(null);
    try {
      const path = `/api/instances/${encodeURIComponent(instance.instanceId)}${action === "signOut" ? "/auth/sign-out" : ""}`;
      // Hide leaves the account out of every model list until Unhide (Settings → AI → More providers).
      const init = action === "signOut" ? { method: "POST" } : action === "remove" ? { method: "DELETE" } : { method: "PATCH", body: JSON.stringify({ hidden: true }) };
      await showInstances(await api(path, init)).catch(() => {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const item = "ui-menu-row w-full text-left disabled:cursor-not-allowed disabled:opacity-50";
  return (
    <div ref={menuRef} className="relative flex items-center gap-1">
      {canRemove && <button type="button" disabled={busy || usedBy > 0} onClick={() => setConfirm("remove")}
        title={usedBy > 0 ? t("accounts.inUse", { count: String(usedBy) }) : undefined}
        className="rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-danger hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50">
        {t("accounts.remove")}
      </button>}
      <button type="button" onClick={() => setOpen((value) => !value)} disabled={busy} aria-haspopup="menu" aria-expanded={open}
        aria-label={t("accounts.menu", { name: engineDisplayName(instance) })}
        className="flex size-8 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-control hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50">
        {busy ? <Loader2 size={14} className="animate-spin" /> : <MoreHorizontal size={16} />}
      </button>
      {open && (
        <div role="menu" className={cn("absolute right-0 top-full z-40 mt-1 w-[220px] overflow-hidden text-[13px]", MENU_SHEET)}>
          <button type="button" role="menuitem" disabled={signingIn} className={cn(item, "text-ink")} onClick={() => { setOpen(false); onRename(); }}>{t("accounts.rename")}</button>
          {canSignOut && <button type="button" role="menuitem" className={cn(item, "text-ink")} onClick={() => { setOpen(false); setConfirm("signOut"); }}>{t("accounts.signOut")}</button>}
          {canHide && <button type="button" role="menuitem" disabled={usedBy > 0} title={t("engines.hideHint")} className={cn(item, "text-ink")} onClick={() => { setOpen(false); void run("hide"); }}>{t("engines.hide")}</button>}
          {(canRemove || canHide) && usedBy > 0 && <p className="px-3 pb-1 pt-0.5 text-[11px] leading-snug text-ink-secondary">{t("accounts.inUse", { count: String(usedBy) })}</p>}
        </div>
      )}
      {error && <p role="alert" className="absolute right-0 top-full z-30 mt-1 w-[260px] rounded-lg bg-card p-2 text-[12px] text-danger shadow-lg">{error}</p>}
      <ConfirmDialog
        open={confirm === "signOut"}
        title={t("accounts.signOutTitle", { name: engineDisplayName(instance) })}
        body={signOutBody(instance)}
        confirmLabel={t("accounts.signOut")}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void run("signOut")}
      />
      <ConfirmDialog
        open={confirm === "remove"}
        title={t("accounts.removeTitle", { name: engineDisplayName(instance) })}
        body={t(COPY[group].removeBody)}
        confirmLabel={t("accounts.remove")}
        tone="neutral"
        onCancel={() => setConfirm(null)}
        onConfirm={() => void run("remove")}
      />
    </div>
  );
}

function RenameForm({ instance, onDone }: { instance: InstanceInfo; onDone: () => void }) {
  const dispatch = useStoreDispatch();
  const [name, setName] = useState(engineDisplayName(instance));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const next = name.trim();
    if (!next || next === engineDisplayName(instance)) return onDone();
    setSaving(true);
    setError(null);
    try {
      const { instances } = await api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "PATCH", body: JSON.stringify({ displayName: next }) });
      if (Array.isArray(instances)) dispatch({ type: "instances", instances });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="flex min-w-0 flex-1 flex-col gap-1" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="flex gap-2">
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoFocus disabled={saving}
          aria-label={t("accounts.nameLabel")}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onDone(); } }}
          className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-accent-border disabled:opacity-50" />
        <button type="submit" disabled={saving || !name.trim()} className="rounded-lg bg-raised px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50">
          {saving ? <Loader2 size={13} className="animate-spin" /> : t("common.save")}
        </button>
        <button type="button" onClick={onDone} disabled={saving} className="rounded-lg px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-control">{t("common.cancel")}</button>
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </form>
  );
}

function AccountRow({ group, instance, several, signingIn, onSignIn, onSignInDone }: {
  group: AccountGroup;
  instance: InstanceInfo;
  /** The card lists more than one account, so a device code could be entered while ChatGPT shows another of them. */
  several: boolean;
  signingIn: boolean;
  onSignIn: () => void;
  onSignInDone: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [using, setUsing] = useState(false);
  const [useError, setUseError] = useState<string | null>(null);
  const showInstances = useShowInstances();
  const signInButton = useRef<HTMLButtonElement>(null);
  const signInPanel = useRef<HTMLDivElement | null>(null);
  const focusWasInPanel = useRef(false);
  const panelRef = useCallback((node: HTMLDivElement | null) => {
    signInPanel.current = node;
    if (!node) return;
    return () => { focusWasInPanel.current = node.contains(document.activeElement); };
  }, []);
  const wasSigningIn = useRef(false);
  const state = accountState(instance);
  const account = instance.snapshot.account;
  // This server cannot run the provider's sign-in (a remote browser for a local-only flow): say why, offer nothing.
  const blocked = blockedReasonText(instance.snapshot);
  const offered = state === "signedOut" && !blocked ? instance.snapshot.computerAccount : undefined;
  const detail = blocked && state !== "signedIn" ? blocked : state === "signedIn"
    ? group === "claude" ? claudeSignedInText(account)
    : account?.method === "api-key" ? t("accounts.apiKey") : [account?.email, account?.organization, account?.source === "computer" ? t("accounts.computerAccount") : undefined].filter(Boolean).join(" · ") || t(group === "antigravity" ? "engineSetup.antigravity.signedInGoogle" : "accounts.signedIn")
    : state === "signedOut" ? t("accounts.notSignedIn")
    : state === "unknown" ? t("accounts.unknown")
    : group === "antigravity" ? t("onboarding.engines.needsSetup")
    : instance.snapshot.reason
      ? localizedEngineCliReason(instance.snapshot.reason, instance.snapshot.reasonCode)
      : t("onboarding.engines.needsSetup");
  const setsUp = group === "antigravity" && state === "unavailable";
  const signedIn = state === "signedIn";
  const useComputer = async () => {
    setUsing(true);
    setUseError(null);
    try {
      await showInstances(await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/auth/use-computer`, { method: "POST", body: JSON.stringify({}) }));
    } catch (cause) {
      setUseError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUsing(false);
    }
  };
  useEffect(() => {
    if (group === "antigravity" && signingIn && signedIn) onSignInDone();
  }, [group, signingIn, signedIn, onSignInDone]);
  useEffect(() => {
    const opened = signingIn && !wasSigningIn.current, closed = !signingIn && wasSigningIn.current;
    wasSigningIn.current = signingIn;
    if (closed && focusWasInPanel.current) signInButton.current?.focus();
    if (opened) requestAnimationFrame(() => signInPanel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
  }, [signingIn]);

  return (
    <li data-account={instance.instanceId} data-account-state={state} className="px-3 py-2.5">
      <div className="flex min-h-9 items-center gap-3">
        <span aria-hidden="true" className={cn("flex size-6 shrink-0 items-center justify-center rounded-full",
          state === "signedIn" ? "bg-success/15 text-success" : "bg-control text-ink-secondary")}>
          {state === "signedIn" ? <Check size={13} /> : <span className={cn("size-1.5 rounded-full", state === "signedOut" ? "bg-warning" : "bg-ink-tertiary")} />}
        </span>
        {renaming ? <RenameForm instance={instance} onDone={() => setRenaming(false)} /> : (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-ink" title={engineDisplayName(instance)}>{engineDisplayName(instance)}</div>
              <div className="truncate text-[12px] text-ink-secondary" title={detail}>{detail}</div>
            </div>
            {state !== "signedIn" && state !== "unavailable" && !blocked && !signingIn && (
              <button ref={signInButton} type="button" onClick={onSignIn} className={cn("shrink-0 rounded-lg px-3 py-1.5 text-[12px] font-semibold",
                state === "signedOut" && !offered ? "bg-accent text-white hover:brightness-110" : "bg-control text-ink hover:bg-raised-hover")}>
                {t("accounts.signIn")}
              </button>
            )}
            <AccountMenu group={group} instance={instance} signingIn={signingIn && !setsUp} onRename={() => setRenaming(true)} />
          </>
        )}
      </div>
      {offered && (
        <div data-account-offer={instance.instanceId} className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pl-9 pt-1">
          <span className="min-w-[10rem] flex-1 break-words text-[12px] leading-snug text-ink-secondary">
            {offered.email ? t("accounts.computerOffer", { email: offered.email }) : t("accounts.computerOfferNoEmail")}
          </span>
          <button type="button" disabled={using} onClick={() => void useComputer()}
            className="flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50">
            {using && <Loader2 size={13} className="animate-spin" />}{t("accounts.useComputer")}
          </button>
        </div>
      )}
      {useError && <p role="alert" className="pl-9 pt-1 text-[12px] text-danger">{useError}</p>}
      {setsUp && <div data-account-setup={instance.instanceId} className="pl-9"><EngineSetup instance={instance} unframed inAccount /></div>}
      {group === "claude" && signedIn && !signingIn && <div className="ps-9">
        <ClaudeSignInFacts account={account} />
        <ClaudeRenewal account={account} onSignIn={onSignIn} className="mt-2" />
      </div>}
      {signingIn && !setsUp && (
        <div ref={panelRef} className="pl-9">
          {group === "claude"
            ? <ClaudeSignIn instance={instance} onDone={onSignInDone} />
            : group === "antigravity"
            ? <div data-account-sign-in={instance.instanceId}><AntigravitySignIn instance={instance} onDone={onSignInDone} /></div>
            : <>
              {several && instance.authentication?.method === "device-code" && <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{t("accounts.chatgptDeviceHint")}</p>}
              <DeviceSignIn instanceId={instance.instanceId} provider="codex" browserPkce={instance.authentication?.method === "browser-pkce"} autoStart onDone={onSignInDone} />
            </>}
        </div>
      )}
      {group === "chatgpt" && state === "signedIn" && instance.snapshot.chatgptPlan && (
        <div className="pl-9"><ChatGptPlanStatus instanceId={instance.instanceId} welcome={false} /></div>
      )}
      {group === "antigravity" && instance.freeUpSpace && <div className="pl-9"><AntigravityFreeSpace instance={instance} /></div>}
    </li>
  );
}

/** Names a new account and hands its id back, so the caller can start its sign-in at once. */
export function AddAccount({ label, endpoint, extra, folder: offerFolder = false, describedBy, onAdded }: {
  label: string;
  endpoint: string;
  extra?: Record<string, unknown>;
  folder?: boolean;
  describedBy?: string;
  onAdded: (instanceId: string) => void;
}) {
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const body = { displayName: name.trim(), ...extra, ...(offerFolder && folder.trim() ? { configDir: folder.trim() } : {}) };
      const created = await api(endpoint, { method: "POST", body: JSON.stringify(body) });
      if (Array.isArray(created.instances)) dispatch({ type: "instances", instances: created.instances });
      setOpen(false);
      setName("");
      setFolder("");
      if (typeof created.instanceId === "string") onAdded(created.instanceId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} aria-describedby={describedBy} className="flex min-h-8 w-fit items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] font-medium text-ink-secondary outline-none hover:bg-control hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
        <Plus size={14} />{label}
      </button>
    );
  }
  return (
    <form data-add-account={endpoint} className="space-y-2.5 rounded-xl border border-hairline/50 bg-app p-3" onSubmit={(event) => { event.preventDefault(); void add(); }}>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink">
        {t("accounts.nameLabel")}
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("accounts.namePlaceholder")} maxLength={80} autoFocus required disabled={saving} aria-describedby={describedBy}
          className="rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] font-normal text-ink outline-none focus:border-accent-border disabled:opacity-50" />
      </label>
      {offerFolder && (
        <details className="text-[12px] text-ink-secondary">
          <summary className="cursor-pointer select-none hover:text-ink">{t("accounts.folderToggle")}</summary>
          <input value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="~/.claude-work" maxLength={4096} spellCheck={false} disabled={saving}
            aria-label={t("accounts.folderToggle")}
            className="mt-2 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12px] text-ink outline-none focus:border-accent-border disabled:opacity-50" />
          <p className="mt-1 leading-relaxed">{t("accounts.folderHint")}</p>
        </details>
      )}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => { setOpen(false); setError(null); }} disabled={saving} className="rounded-lg px-3 py-1.5 text-[12px] text-ink-secondary hover:bg-control disabled:opacity-50">{t("common.cancel")}</button>
        <button type="submit" disabled={saving || !name.trim()} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50">
          {saving && <Loader2 size={13} className="animate-spin" />}{t("accounts.addSubmit")}
        </button>
      </div>
    </form>
  );
}

/** One card for a provider's accounts: who is signed in, one button for whoever is not, and one way to add another. */
export function AccountsCard({ group, accounts, advanced, bare = false }: { group: AccountGroup; accounts: InstanceInfo[]; advanced?: ReactNode; bare?: boolean }) {
  const [signingIn, setSigningIn] = useState<readonly string[]>([]);
  const startSignIn = (instanceId: string) => setSigningIn((current) => group === "antigravity" ? [...current.filter((id) => id !== instanceId), instanceId] : [instanceId]);
  const endSignIn = (instanceId: string) => setSigningIn((current) => current.includes(instanceId) ? current.filter((id) => id !== instanceId) : current);
  const shown = accounts.map((instance) => instance.instanceId);
  const wereShown = useRef(shown);
  useEffect(() => {
    const gone = wereShown.current.filter((id) => !shown.includes(id));
    wereShown.current = shown;
    if (gone.length) setSigningIn((current) => current.filter((id) => !gone.includes(id)));
  });
  const primary = accounts[0]!;
  const listed = group === "antigravity" || accounts.some((instance) => instance.snapshot.state === "available");
  const policy = accounts.find((instance) => instance.policy)?.policy;
  // Only the browser sign-in can be refused by a ChatGPT organization; Codex's own device-code sign-in is not.
  const browserAccounts = group === "chatgpt" && accounts.some((instance) => instance.snapshot.chatgptPlan === true || instance.authentication?.method === "browser-pkce");
  const noteId = useId();
  return (
    <EngineCard instance={primary} summary={summaryFor(group, accounts)} bare={bare}>
      {policy && <p className="mb-3 text-[12px] leading-relaxed text-ink-secondary">
        <span className="font-medium text-ink">{t("policy.managedBy", { organization: policy.organizationName })}</span> · {policy.reason}
      </p>}
      {!listed ? <EngineSetup instance={primary} unframed /> : (
        <div className="space-y-2">
          <ul data-accounts={group} className="divide-y divide-hairline/40 rounded-xl border border-hairline/50 bg-panel/40">
            {accounts.map((instance) => (
              <AccountRow key={instance.instanceId} group={group} instance={instance} several={accounts.length > 1}
                signingIn={signingIn.includes(instance.instanceId)}
                onSignIn={() => startSignIn(instance.instanceId)}
                onSignInDone={() => endSignIn(instance.instanceId)} />
            ))}
          </ul>
          {!primary.snapshot.authenticationUnavailableReason && <>
            <AddAccount label={t(COPY[group].add)} endpoint={`/api/instances/${group}-accounts`} folder={group === "claude"}
              extra={group === "antigravity" ? { sourceInstanceId: (accounts.find((instance) => instance.snapshot.state === "available") ?? primary).instanceId } : undefined}
              describedBy={browserAccounts ? noteId : undefined} onAdded={startSignIn} />
            {browserAccounts && <p id={noteId} className="px-2 text-[12px] leading-relaxed text-ink-secondary">{t("accounts.addChatgptWorkspaceNote")}</p>}
          </>}
          {group === "antigravity" && <AntigravityOwnCli accounts={accounts} />}
          {group === "chatgpt" && <p data-codex-shared-setup className="px-2 text-[12px] leading-relaxed text-ink-secondary">{t("accounts.chatgptSharedSetupNote")}</p>}
        </div>
      )}
      <EngineUpdate instance={primary} className="mt-3" />
      {primary.snapshot.warning && <EngineWarningNotice warning={primary.snapshot.warning} className="mt-3" />}
      {advanced}
    </EngineCard>
  );
}
