// Dev-only: the real Settings window of a self-hosted server, as its admin sees it, served at /licence-preview.html; not in
// the packaged app. Every request is answered here, so it needs no server.
// ?state=connected|pasted|env|kept|renewed|grace|graceover|lapsed|over|domains|waiting|never|unlicensed
//   |sdk|sdkfull|sdkfailing|sdkrefused|sdklapsed|sdkfree&page=overview|people|customers&customers=some|empty|locked|http|origin|full|free|twins|names|stopfails&sandbox=off&skin=midnight|daylight&lang=pt-br
// `never`: a free server install that never had a licence (no card, as before the card existed). `waiting`: connected to
// MausBot, no licence yet. `unlicensed`: a server from before the card, or a desktop.
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const params = new URLSearchParams(location.search);
const page = params.get("page") ?? "overview";
const state = params.get("state") ?? "connected";

const BASE = {
  valid: true, source: "file", customer: "Acme Analytical", plan: "business-server", seats: 20, features: ["budgets", "whitelabel"],
  expiresAt: "2026-12-31", expiresInDays: 34, graceEndsAt: "2027-01-14", graceDaysLeft: null, notice: null, seatsUsed: 14, seatDomains: [] as string[],
  files: true, shown: true, connected: true,
};
const GRACE = { connected: false, expiresAt: "2026-11-23", expiresInDays: -4, graceEndsAt: "2026-12-07", graceDaysLeft: 10 };
const NONE = { valid: false, source: null, customer: null, plan: null, seats: null, features: [], expiresAt: null, expiresInDays: null, graceEndsAt: null, seatsUsed: 3, connected: false };
const SDK = {
  ...BASE, source: "last-good", renewed: true, plan: "sdk-company", seats: null, features: ["whitelabel"], seatsUsed: 2, connected: false,
  tenants: 25, tenantsUsed: 3, refreshedAt: "2026-12-30T08:00:00.000Z", refreshResult: "current", refreshDetail: null,
};
const LICENCE: Record<string, unknown> = {
  connected: BASE,
  pasted: { ...BASE, connected: false },
  env: { ...BASE, source: "env", connected: false },
  kept: { ...BASE, source: "last-good", connected: false },
  renewed: { ...BASE, source: "last-good", renewed: true, connected: false },
  grace: { ...BASE, ...GRACE },
  graceover: { ...BASE, ...GRACE, seatsUsed: 23 },
  lapsed: { ...BASE, valid: false, connected: false, features: [], expiresAt: "2026-10-31", expiresInDays: -27, graceEndsAt: "2026-11-14", graceDaysLeft: 0 },
  over: { ...BASE, seatsUsed: 23 },
  domains: { ...BASE, seatsUsed: 23, seatDomains: ["@acme.example"] },
  waiting: { ...BASE, ...NONE },
  never: { ...BASE, ...NONE, shown: false },
  sdk: SDK,
  sdkfull: { ...SDK, tenantsUsed: 25 },
  sdkfailing: { ...SDK, refreshResult: "unreachable", refreshDetail: "fetch failed" },
  sdkrefused: { ...SDK, refreshResult: "refused", refreshDetail: "blocked" },
  sdklapsed: { ...SDK, valid: false, features: [], expiresAt: "2026-10-31", expiresInDays: -27, graceEndsAt: "2026-11-03", graceDaysLeft: 0 },
  sdkfree: { ...BASE, ...NONE, tenants: null, tenantsUsed: 1 },
  unlicensed: { error: "not found" },
};
const HOUR = 3_600_000;
const BOTS = [["piper", "Piper", "blue"], ["alma", "Alma", "orange"], ["otto", "Otto", "green"], ["ines", "Ines", "pink"], ["remy", "Remy", "purple"]].map(([id, name, color]) => ({
  id, name, color, threadId: "t-" + id, tasks: [], messages: [], modelSelection: { instanceId: "claude", model: "fixture-large" },
}));
const customerBot = (at: number, over: object = {}) => ({ botId: BOTS[at]!.id, name: BOTS[at]!.name, state: "on", answers: 0, failures: 0, waiting: 0, ...over });
const CUSTOMERS = [
  { id: "east", bots: [customerBot(4, { state: "hold", blocked: "recovery_required" })] },
  { id: "harbour-4021", bots: [customerBot(1, { state: "off", paused: true, answers: 6, lastActivityAt: Date.now() - 50 * HOUR })] },
  { id: "north", bots: [customerBot(0, { answers: 128, failures: 2, lastFailure: "provider_limit", lastActivityAt: Date.now() - 600_000 }), customerBot(2, { answers: 41, waiting: 1, lastActivityAt: Date.now() - 2 * HOUR })] },
  { id: null, bots: [customerBot(3, { answers: 3, lastActivityAt: Date.now() - 80 * HOUR })] },
];
const shownCustomers = params.get("customers") ?? "some";
/** Two customers whose IDs differ only in capital letters. */
const TWINS = [{ id: "acme", bots: [customerBot(1, { answers: 12, lastActivityAt: Date.now() - 3 * HOUR })] }, { id: "Acme", bots: [customerBot(2, { answers: 57, lastActivityAt: Date.now() - HOUR })] }];
/** Names a customer could have chosen to look like something else: markup, and marks that turn the words around them. */
const NAMES = [{ id: "north", bots: [customerBot(0, { name: "<b>Piper</b>", answers: 9 }), customerBot(1, { name: "\u202eAlma\u202c", answers: 4 }), customerBot(2, { name: "\u05d0\u05dc\u05de\u05d4", answers: 2 })] }];
const LOCKS: Record<string, string> = { locked: "confirm_on_server", http: "https_required", origin: "admin_origin_required" };
const VIEW = {
  shown: true, locked: LOCKS[shownCustomers] ?? null, ...(shownCustomers === "origin" ? { adminOrigin: "https://admin.acme.example" } : {}), ...(shownCustomers === "http" ? {} : { command: "openmausbot pair" }), licensed: shownCustomers !== "free", engines: ["claude", "openai"], backupAt: Date.now() - 5 * HOUR, ...(params.get("sandbox") === "off" ? { sandboxOff: true } : {}),
  used: ({ empty: 0, full: 25, free: 1, names: 1, twins: 5 } as Record<string, number>)[shownCustomers] ?? 3, limit: shownCustomers === "free" ? 1 : 25,
  customers: shownCustomers === "empty" ? [] : shownCustomers === "free" ? [CUSTOMERS[1]] : shownCustomers === "names" ? NAMES : shownCustomers === "twins" ? [...TWINS, ...CUSTOMERS] : CUSTOMERS,
};
const KEYS = (tenant: string) => ({ botId: "piper", id: "11111111-2222-4333-8444-555555555555", tenant, endpoint: "https://bots.acme.example/hooks/platform/v1/piper", key: "omp_example-key", workerKey: "omw_example-key", monitorKey: "ommon_example-key" });
const instance = (instanceId: string, displayName: string, models: string[], snapshot: object) => ({
  instanceId, displayName, driverKind: instanceId, snapshot, models: { default: models[0] ?? "", options: models.map((label) => ({ id: label.toLowerCase().replaceAll(" ", "-"), label })) },
});
/** What the server says to a change, from the page's own request. */
function changed(path: string, body: Record<string, string>): unknown {
  if (path === "/api/customers/test") return { id: "00000000-0000-4000-8000-000000000000" };
  const id = body.customer!;
  if (path === "/api/customers") return { keys: [KEYS(id)], failed: [], view: { ...VIEW, used: VIEW.used + 1, customers: [...VIEW.customers, { id, bots: [customerBot(0, { name: body.name })] }] } };
  const stays = shownCustomers === "stopfails" ? "otto" : "";
  const renewed = body.action === "keys" || body.action === "resume" && VIEW.customers.some((one) => one?.id === id && one.bots.some((bot) => bot.state === "hold"));
  return { keys: renewed ? [KEYS(id)] : [], failed: stays ? [{ botId: stays, error: "busy" }] : [], view: { ...VIEW, customers: VIEW.customers.flatMap((one) => one?.id !== id ? [one] : body.action === "remove" ? [] : [{ ...one, bots: one.bots.map((bot) => body.action === "keys" ? bot : body.action === "pause" && bot.botId !== stays ? { ...bot, state: "off", paused: true } : { ...bot, state: "on", paused: undefined, blocked: undefined }) }]) } };
}
const PEOPLE = ["maya@acme.example", "sam@acme.example", "lee@acme.example", "noor@acme.example", "ravi@acme.example"];

const CONFIG = {
  composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 10 }, localVm: { mode: "shared", maxInstances: 1 },
  profile: { name: "Maya Shah", email: "maya@acme.example" }, features: { savedSteps: false },
  onboarding: { completedAt: "2026-01-01", version: 1, reelSeen: true, hintsSeen: [] },
  edition: { edition: state === "unlicensed" || state === "none" ? "oss" : "enterprise", features: [] }, browserProfiles: [], managedPolicy: null,
  ...(page === "customers" ? { customers: true } : {}),
  signIn: { admins: [PEOPLE[0]], members: PEOPLE.slice(1) }, membership: { authority: "local", pairingCodes: true },
};
const ANSWERS: Record<string, unknown> = {
  "/api/instances": { instances: page !== "customers" ? [] : [instance("claude", "Claude", ["Fixture Large", "Fixture Small"], { state: "available", authenticated: true }),
    instance("openai", "OpenAI", ["Fixture Fast"], { state: "available", authenticated: false }), instance("gemini", "Gemini", ["Fixture Pro"], { state: "available", authenticated: true })] },
  "/api/customers": VIEW, "/api/customers/test/00000000-0000-4000-8000-000000000000": { status: "answered", reply: "Hello! I can help with orders, deliveries and returns. What is your order number?" }, "/api/config": CONFIG,
  "/api/auth/session": { kind: "session", id: "s1", label: "Chrome on Mac", email: PEOPLE[0], scopes: ["admin", "client"], expiresAt: 0 },
  "/api/auth/sessions": { sessions: PEOPLE.map((email, index) => ({ id: `s${index}`, email, lastSeenAt: Date.now() - index * 3_600_000, scopes: index === 0 ? ["admin", "client"] : ["client"] })), current: "s0" },
  "/api/routines": { routines: [], runs: [] }, "/api/webhooks": { webhooks: [], attempts: [] }, "/api/bots": { bots: page === "customers" ? BOTS : [], groups: [] },
  "/api/usage": { groups: [] },
  "/api/license": LICENCE[state] ?? BASE,
};
const realFetch = window.fetch.bind(window);
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input), location.href);
  if (url.origin !== location.origin || !(url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/"))) return realFetch(input, init);
  if (url.pathname === "/.well-known/openmausbot/environment") {
    return Promise.resolve(Response.json({ environmentId: "5d0c6f2e-9c1a-4c57-8f0e-2b7a1d3e4f50", label: "acme", capabilities: { emailSignIn: true } }));
  }
  if (url.pathname.startsWith("/api/customers") && init?.method === "POST") return Promise.resolve(Response.json(changed(url.pathname, JSON.parse(String(init.body)))));
  const status = url.pathname === "/api/license" && state === "unlicensed" ? 404 : 200;
  return Promise.resolve(new Response(JSON.stringify(ANSWERS[url.pathname] ?? {}), { status, headers: { "content-type": "application/json" } }));
};
class QuietEventSource {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null;
  readyState = 1;
  constructor(readonly url: string) { setTimeout(() => this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "run:0" }) }), 50); }
  addEventListener() {} removeEventListener() {} close() {}
}
Object.assign(window, { EventSource: QuietEventSource });
try {
  localStorage.setItem("omb-advanced-mode", params.get("mode") === "advanced" ? "1" : "0");
} catch { /* blocked storage */ }

const [{ StoreProvider }, { useStoreDispatch, useStoreSelector }, { SettingsModal }, { applySkin, readSkin, SKIN_IDS }, { loadLocale }] = await Promise.all([
  import("@/state/store"), import("@/state/store-select"), import("@/components/SettingsModal"), import("@/lib/skins"), import("@/lib/i18n"),
]);

function SettingsView() {
  const loaded = useStoreSelector((app) => app.config !== null), open = useStoreSelector((app) => app.appSettingsOpen), dispatch = useStoreDispatch();
  useEffect(() => { if (loaded) dispatch({ type: "toggleAppSettings", open: true, section: page as never }); }, [loaded, dispatch]);
  // A phone-width window opens on the list of pages: open the page, as a person would.
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      if (document.querySelector("[data-settings-page-body]")) return clearInterval(timer);
      document.querySelector<HTMLElement>(`[data-settings-page="${page}"]`)?.click();
    }, 100);
    return () => clearInterval(timer);
  }, [open]);
  return open ? <SettingsModal /> : null;
}

const asked = params.get("skin");
applySkin((SKIN_IDS as readonly string[]).includes(asked ?? "") ? asked as Parameters<typeof applySkin>[0] : readSkin());
await loadLocale(params.get("lang") ?? "en");
createRoot(document.getElementById("root")!).render(<StrictMode><StoreProvider><SettingsView /></StoreProvider></StrictMode>);
