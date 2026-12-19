// Dev-only: the real Settings window on its Vault page, with each secret's Mask in chat switch and the Masked words group,
// against made-up answers, served at /masked-words-preview.html; not in the packaged app. Every request is answered here.
// ?state=list|empty|loading|error|forbidden|locked-only|warning|reveal|confirm&skin=midnight|daylight&lang=de
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { GithubSignInStatus } from "../shared/github-sign-in";
import type { LoginSummary } from "../shared/logins";
import type { MaskedEntry, MaskedListing, MaskedScrubber, VaultSecret } from "../shared/vault";
import type { VaultList } from "@/lib/vault";
import "./styles.css";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "list";
const AT = Date.UTC(2026, 10, 24, 9, 0);
const GITHUB_LOGIN = "maya-shah";
const REVEALED = "dummy-word-1234";

const LOGIN: LoginSummary = {
  id: "login-staging", site: "example.com", hosts: ["staging.example.com"], exactHost: false, username: "qa-user@example.com",
  hasTotp: true, source: "settings", bots: ["chief", "inbox"], createdAt: AT, lastUsedAt: AT,
};
const STRIPE: VaultSecret = { id: "secret-stripe", name: "Stripe test key", source: "settings", bots: ["chief"], createdAt: AT, updatedAt: AT, lastUsedAt: AT };
const DB_USER: VaultSecret = { id: "secret-db-user", name: "Staging DB username", source: "card", bots: "all", createdAt: AT, updatedAt: AT };
const DB_HOST: VaultSecret = { id: "secret-db-host", name: "Staging DB host", source: "settings", bots: "all", masked: false, createdAt: AT, updatedAt: AT };

const OWNED: MaskedEntry[] = [
  { id: STRIPE.id, source: "vault-secret", name: STRIPE.name, bots: STRIPE.bots, length: 32, removable: true },
  { id: DB_USER.id, source: "vault-secret", name: DB_USER.name, bots: DB_USER.bots, length: 12, removable: true },
  { id: "word-codename", source: "custom", name: "Project codename", bots: ["research"], length: 9, removable: true },
  { id: "word-nickname", source: "custom", name: "Custom word", bots: "all", length: 6, removable: true },
];
const LOCKED: MaskedEntry[] = [
  { id: LOGIN.id, source: "login-password", name: `${LOGIN.site} (${LOGIN.username})`, bots: LOGIN.bots, length: 16, removable: false },
  { id: `totp:${LOGIN.id}`, source: "totp", name: `${LOGIN.site} (${LOGIN.username})`, bots: LOGIN.bots, length: 32, removable: false },
  { id: "github-token:owner", source: "github-token", name: "GitHub sign-in token", bots: "all", length: 40, removable: false },
];
const SCRUBBERS: MaskedScrubber[] = [{ source: "email", count: 2 }, { source: "icloud", count: 1 }, { source: "telegram", count: 1 }, { source: "boat", count: 1 }];

const emptyVault = state === "empty";
const VAULT: VaultList = {
  logins: emptyVault ? [] : [LOGIN],
  secrets: emptyVault ? [] : state === "locked-only" ? [DB_HOST] : [STRIPE, DB_USER, DB_HOST],
  onePassword: { connected: false },
};
const LISTING: MaskedListing = emptyVault ? { entries: [], scrubbers: [] }
  : { entries: state === "locked-only" ? LOCKED : [...OWNED, ...LOCKED], scrubbers: SCRUBBERS };
const GITHUB: GithubSignInStatus = { state: "signed-in", login: GITHUB_LOGIN, source: "mausbot", scopes: ["repo"], checkedAt: AT };
const REFUSED = {
  list: { error: "Only an admin can see or change what the Vault masks." },
  reveal: { error: "Only the owner at their own computer, or an admin, can do this." },
};

const CONFIG = {
  composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 10 }, localVm: { mode: "shared", maxInstances: 1 },
  profile: { name: "Maya Shah", email: "maya@example.com" }, features: { savedSteps: false },
  onboarding: { completedAt: "2026-01-01", version: 1, reelSeen: true, hintsSeen: [] },
  edition: { edition: "community", features: [] }, browserProfiles: [], managedPolicy: null,
  signIn: { admins: [], members: [] }, membership: { authority: "local", pairingCodes: true }, cloudHome: false,
};
const ANSWERS: Record<string, unknown> = {
  "/api/instances": { instances: [] }, "/api/config": CONFIG,
  "/api/auth/session": { kind: "session", id: "s1", label: "Chrome on Mac", email: "maya@example.com", scopes: ["admin", "client"], expiresAt: 0 },
  "/api/auth/sessions": { sessions: [{ id: "s1" }], current: "s1" }, "/api/routines": { routines: [], runs: [] }, "/api/webhooks": { webhooks: [], attempts: [] },
  "/api/bots": { bots: [{ id: "chief", name: "Chief", threadId: "t-chief" }, { id: "research", name: "Research", threadId: "t-research" }, { id: "inbox", name: "Inbox", threadId: "t-inbox" }], groups: [] },
  "/api/vault": VAULT,
  "/api/github/sign-in": GITHUB,
};

/** Set once the Masked words list has its answer, so the picture is taken of what that answer draws. */
let listAnswered = false;
const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

function maskedListAnswer(): Promise<Response> {
  if (state === "loading") return new Promise<Response>(() => {});
  listAnswered = true;
  if (state === "error") return reply({}, 500);
  if (state === "forbidden") return reply(REFUSED.list, 403);
  return reply(LISTING);
}

function vaultAnswer(path: string, method: string): Promise<Response> | null {
  if (path === "/api/vault/masked") return maskedListAnswer();
  if (path.startsWith("/api/vault/masked/") && path.endsWith("/reveal")) return state === "forbidden" ? reply(REFUSED.reveal, 403) : reply({ value: REVEALED });
  if (path === "/api/vault/masked/words" && method === "POST") return reply({ word: OWNED[2] }, 201);
  if (path.startsWith("/api/vault/masked/words/")) return reply({});
  if (path.startsWith("/api/vault/secrets")) return reply({ secret: STRIPE });
  return null;
}

const realFetch = window.fetch.bind(window);
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input), location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return realFetch(input, init);
  return vaultAnswer(url.pathname, (init?.method ?? "GET").toUpperCase()) ?? reply(ANSWERS[url.pathname] ?? {});
};
class QuietEventSource {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null;
  readyState = 1;
  constructor(readonly url: string) { setTimeout(() => this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "run:0" }) }), 50); }
  addEventListener() {} removeEventListener() {} close() {}
}
Object.assign(window, { EventSource: QuietEventSource });
try { localStorage.setItem("omb-advanced-mode", "0"); } catch { /* blocked storage */ }

const [{ StoreProvider }, { useStoreDispatch, useStoreSelector }, { SettingsModal }, { githubSignIn }, { applySkin, readSkin, SKIN_IDS }, { loadLocale }] = await Promise.all([
  import("@/state/store"), import("@/state/store-select"), import("@/components/SettingsModal"), import("@/lib/github-sign-in"), import("@/lib/skins"), import("@/lib/i18n"),
]);

function SettingsView() {
  const loaded = useStoreSelector((app) => app.config !== null), open = useStoreSelector((app) => app.appSettingsOpen), dispatch = useStoreDispatch();
  useEffect(() => { if (loaded) dispatch({ type: "toggleAppSettings", open: true, section: "vault" }); }, [loaded, dispatch]);
  return open ? <SettingsModal /> : null;
}

const pause = () => new Promise((done) => setTimeout(done, 100));

/** What `find` finds once the page draws it, or null after eight seconds. */
async function until<T>(find: () => T | null | undefined | false): Promise<T | null> {
  for (let tries = 0; tries < 80; tries++) {
    const found = find();
    if (found) return found;
    await pause();
  }
  return null;
}

function typeInto(field: HTMLInputElement | null | undefined, text: string) {
  if (!field) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The warning is reached as a person reaches it: Add, Add a secret, the GitHub login as its value, Save. */
async function walkToWarning() {
  const add = await until(() => document.querySelector<HTMLButtonElement>("[data-settings-block='saved-list'] [data-settings-actions] button:not(:disabled)"));
  add?.click();
  const choice = await until(() => document.querySelectorAll<HTMLButtonElement>("[data-vault-add] button")[1]);
  choice?.click();
  const form = await until(() => document.querySelector<HTMLFormElement>("[data-secret-form]"));
  if (!form) return;
  typeInto(form.querySelector<HTMLInputElement>("input[name='secretName']"), "GitHub handle");
  typeInto(form.querySelector<HTMLInputElement>("input[name='secretValue']"), GITHUB_LOGIN);
  await until(() => githubSignIn.snapshot().phase === "ready");
  await pause();
  form.requestSubmit();
}

async function walk() {
  if (state === "warning") await walkToWarning();
  if (state === "reveal") (await until(() => document.querySelector<HTMLButtonElement>("[data-masked-list] [data-masked-row] button:not(:disabled)")))?.click();
  if (state === "confirm") (await until(() => document.querySelector<HTMLButtonElement>("[data-masked-list] [data-masked-row='vault-secret'] button[aria-label^='Stop masking ']")))?.click();
}

const READY: Record<string, string> = { warning: "[data-secret-mask-warning]", reveal: "[data-masked-value]", confirm: "[data-masked-stop-hint]" };

/** The pictures are taken once the state asked for is drawn, scrolled to what it is about. */
async function markReady() {
  const target = READY[state] ?? "[data-settings-block='masked-words']";
  const shown = await until(() => (state === "loading" || listAnswered) && document.querySelector<HTMLElement>(target));
  await pause();
  shown?.scrollIntoView({ block: READY[state] ? "center" : "start" });
  requestAnimationFrame(() => document.body.setAttribute("data-preview-ready", ""));
}

const asked = params.get("skin");
applySkin(SKIN_IDS.find((id) => id === asked) ?? readSkin());
await loadLocale(params.get("lang") ?? "en");
const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><StoreProvider><SettingsView /></StoreProvider></StrictMode>);
void walk();
void markReady();
