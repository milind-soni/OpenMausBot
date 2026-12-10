// Dev-only gallery of Settings → Devices, served at /devices-preview.html; not in the packaged app. It mounts the real
// Settings window over a fake desktop bridge and answers every /api request itself, so nothing reaches a server.
// ?place=computer|cloud&devices=full|none|one|ten&bots=full|none|unknown|forbidden&tailscale=unknown|not-installed|no-cli|signed-out|needs-approval|magicdns|ready|unshared
//  &check=1 (presses the private network's button once loaded) &select=<device id> &add=choose|phone|computer|server|cloud
//  &skin=midnight|daylight&advanced=1&page=<Settings page id>&long=1 (long names)&connect=ok (a server link connects)
//  &join=phone|computer (a new device signs in a few seconds after a code shows)&tailscale=…|not-running|needs-permission
//  &code=1 (a phone code still open) &notice=1 (an update kept Same Wi-Fi on) &retired=1 (an older phone app's link ended)
//  &home=on|off (Always-on home on this computer) &vps=default (a default SSH server too; page=ai&advanced=1 shows the
//  Self-hosted VPS panel under AI's computers) &e2e=0 (an older phone link: a typed code beside the QR)
//  &map=0|1 (the picture above the list off or on, whatever SHOW_DEVICE_MAP says)
//  &updates=1 (Update all: the Mac mini and the Hetzner box can update, this app has one downloaded)
//  &team=1 (a Team Cloud's admin: the Office network section) &office=add|install (its Add form; a connector's set-up steps)
//  &updateAll=open|running|done|older (its dialog with the skipped list open; rows mid-run; rows near the end; a server too
//  old to hold its chats, with Update anyway)
//  &share=open|none (Share this computer opened; with none, no address another device can use) &vpsReach=not-running|asleep|…
//  (why the Hetzner box can't be reached) &shareLink=1 (a link made, then the access list shows it)
//  &setup=pick|nohosts|running|failed|done (Add a device → Your own server, set up over SSH; Set up walks the steps)
//  &offer=<saved id> (main offers Make … my home for that server, e.g. mini in Always-on)
//  &fail=<code> (with setup=failed, e.g. ssh-auth, machine-musl, package) &tunnel=up|down|connecting (the Garage NUC set up
//  over SSH; Reconnect opens it again in a few seconds) &garageState=connected|cantReach (its last server check)
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { parseServerInput } from "../electron/server-address.mjs";
import type { InstallInput, InstallView, SshHost, TunnelState } from "../shared/server-setup.ts";
import { SettingsModal } from "@/components/SettingsModal";
import { overrideDeviceMap } from "@/components/devices/DeviceMap";
import type { CompanionState } from "@/lib/companion-types";
import { loadLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { applySkinChoice, SKIN_IDS, type SkinId } from "@/lib/skins";
import { initialState, StoreContext } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const place = params.get("place") === "cloud" ? "cloud" : "computer";
const shown = params.get("devices") ?? "full";
const full = shown === "full" || shown === "ten";
const ten = shown === "ten";
const tailscale = params.get("tailscale") ?? (full ? "ready" : "unknown");
const skin = params.get("skin") ?? "midnight";
const long = params.get("long") === "1";
const join = params.get("join");
const connectOk = params.get("connect") === "ok";
const homeParam = params.get("home");
const retired = params.get("retired") === "1";
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");
setAdvancedMode(params.get("advanced") === "1");
overrideDeviceMap(params.get("map") === "0" ? false : params.get("map") === "1" ? true : null);
await loadLocale(params.get("lang") ?? "en");

const now = Date.now();
const hostOf = (address: string) => { try { return new URL(/:\/\//.test(address) ? address : `http://${address}`).host; } catch { return address; } };
const MIN = 60_000;
const ready = tailscale === "ready" || tailscale === "unshared";
const tailRoute = { on: ready || tailscale === "magicdns", since: now - 9e8, name: ready ? "ada-macbook.tail4c2e.ts.net" : null, computers: tailscale !== "unshared" };
let companion: CompanionState = {
  enabled: true, keepAwake: false, port: 8810, pairing: null, addresses: ["192.168.1.23"], lan: "192.168.1.23", hosts: ["192.168.1.23"],
  devices: full ? [
    { id: "iphone", name: "Ada’s iPhone 16", createdAt: now - 9e8, lastSeenAt: now - MIN, cloudDesktopAccess: false, e2eAt: now - 5e8, routes: "any", route: "wifi" },
    { id: "pixel", name: long ? "Theo’s Samsung Galaxy S24 Ultra (the family tablet stand)" : "Pixel 9", createdAt: now - 9e8, lastSeenAt: now - 26 * 60 * MIN, cloudDesktopAccess: true, browserControlAccess: true, ...(retired ? {} : { e2eAt: now - 5e8 }), routes: "local", route: null },
    ...(ten ? [
      { id: "ipad", name: "Ada’s iPad Pro", createdAt: now - 9e8, lastSeenAt: now - MIN, cloudDesktopAccess: false, e2eAt: now - 5e8, routes: "any" as const, route: "tailscale" as const },
      { id: "kid", name: "Theo’s Galaxy A54 with a very long name", createdAt: now - 9e8, lastSeenAt: now - 3 * 24 * 60 * MIN, cloudDesktopAccess: false, e2eAt: now - 5e8, routes: "local" as const, route: null },
    ] : []),
  ] : shown === "one" ? [{ id: "iphone", name: "Ada’s iPhone 16", createdAt: now - 9e8, lastSeenAt: now - MIN, cloudDesktopAccess: false, e2eAt: now - 5e8, routes: "any", route: "wifi" }] : [],
  connectedDeviceIds: full ? ["iphone", ...(ten ? ["ipad"] : [])] : shown === "one" ? ["iphone"] : [],
  routes: { wifi: { on: full || shown === "one", since: now - 9e8 }, relay: { on: full, since: now - 9e8 }, tailscale: tailRoute, https: { on: false, since: null } },
  tailnetShare: ready && tailscale !== "unshared" ? { on: true, origin: "http://ada-macbook.tail4c2e.ts.net:8799", https: false, problem: null } : undefined,
  e2e: { enabled: params.get("e2e") !== "0", relay: "connected", node: "relay1.openmausbot.com", descriptor: null },
  ...(params.get("code") === "1" ? { pairing: { code: "482913", token: "omb_pair_PreviewPreviewPreviewPreviewPreviewPreviewP", expiresAt: now + 10 * MIN } } : {}),
  ...(params.get("notice") === "1" ? { notices: ["wifi" as const] } : {}),
};
const alwaysOnHome = { available: true, on: homeParam === "on", platform: "darwin", openAtLogin: homeParam === "on", awake: homeParam === "on" ? "holding" as const : "off" as const, updates: "by-itself" as const };
const problem = ["not-installed", "no-cli", "signed-out", "needs-approval", "not-running", "needs-permission"].includes(tailscale) ? tailscale as CompanionState["tailscaleProblem"] : undefined;
const reply = async (next?: Partial<CompanionState>) => { companion = { ...companion, ...next }; return companion; };
const companionBridge = {
  state: () => reply(), start: () => reply(), stop: () => reply(), keepAwake: () => reply(), refreshTailscale: () => reply(),
  setTailscaleComputers: async () => (problem ? { ...companion, tailscaleProblem: problem } : reply({ routes: { ...companion.routes!, tailscale: { ...tailRoute, on: true, name: "ada-macbook.tail4c2e.ts.net", computers: true } }, tailnetShare: { on: true, origin: "http://ada-macbook.tail4c2e.ts.net:8799", https: false, problem: null } })),
  setTailscale: () => reply(), dismissNotice: () => reply(), renewPairing: () => reply(),
  setRoute: (route: "wifi" | "relay", on: boolean) => reply({ routes: { ...companion.routes!, [route]: { on, since: now } } }),
  pairing: (open: boolean) => {
    if (open && join === "phone") window.setTimeout(() => void reply({ pairing: null, devices: [...companion.devices, { id: "new-phone", name: "Ada’s Pixel 10", createdAt: Date.now(), lastSeenAt: Date.now(), cloudDesktopAccess: false, e2eAt: Date.now(), routes: "any", route: "wifi" }], connectedDeviceIds: [...(companion.connectedDeviceIds ?? []), "new-phone"] }), 2500);
    return reply({ pairing: open ? { code: "482913", token: "omb_pair_PreviewPreviewPreviewPreviewPreviewPreviewP", expiresAt: Date.now() + 10 * MIN } : null });
  },
  cloudDesktop: (id: string, on: boolean) => reply({ devices: companion.devices.map((device) => (device.id === id ? { ...device, cloudDesktopAccess: on } : device)) }),
  browserControl: (id: string, on: boolean) => reply({ devices: companion.devices.map((device) => (device.id === id ? { ...device, browserControlAccess: on } : device)) }),
  routes: (id: string, routes: "any" | "local") => reply({ devices: companion.devices.map((device) => (device.id === id ? { ...device, routes } : device)) }),
  revoke: (id: string) => reply({ devices: companion.devices.filter((device) => device.id !== id) }),
};
type PreviewSsh = { target: string; remotePort: number; localPort: number; folder: string };
const environments: Array<{ id: string; kind: "local" | "remote"; name: string; origin?: string; home?: boolean; color?: string; ssh?: PreviewSsh }> = full ? [
  { id: "local", kind: "local" as const, name: "This computer" },
  { id: "home", kind: "remote" as const, name: "Ada’s Cloud", origin: "https://ada.mausbot.cloud", home: true, color: "violet" },
  { id: "mini", kind: "remote" as const, name: long ? "Studio Mac mini in the back office (rendering and nightly builds)" : "Studio Mac mini", origin: "http://studio-mini.tail4c2e.ts.net:8799" },
  { id: "vps", kind: "remote" as const, name: "Hetzner box", origin: "https://maus.example.com" },
  ...(ten ? [{ id: "lan", kind: "remote" as const, name: "Office NUC", origin: "http://192.168.1.40:8799" }] : []),
  ...(params.has("tunnel") ? [{ id: "garage", kind: "remote" as const, name: "Garage NUC", origin: "http://127.0.0.1:47011", ssh: { target: "ada@192.168.1.40", remotePort: 8799, localPort: 47011, folder: ".openmausbot-server" } }] : []),
] : [{ id: "local", kind: "local" as const, name: "This computer" }];
const statuses = full ? [
  { id: "home", state: "connected", since: now - 9e8, version: "0.1.180", behind: false, install: null },
  { id: "mini", state: "connected", since: now - 9e8, version: "0.1.171", behind: true, install: "global" },
  { id: "vps", state: params.get("vpsState") ?? "cantReach", since: now - 40 * MIN, version: "0.1.180", behind: false, install: "docker", cause: "refused", reach: params.get("vpsReach") ?? "not-running" },
  { id: "garage", state: params.get("garageState") ?? (params.get("tunnel") === "down" ? "cantReach" : "connected"), since: now - 40 * MIN, version: params.get("garageVersion") ?? "0.1.180", behind: params.has("garageVersion"), install: "global" },
] : [];
const lendViews: Record<string, DesktopLendView> = {
  mini: { name: "Studio Mac mini", lendable: true, on: true, connected: true, paused: false },
  vps: { name: "Hetzner box", lendable: true, on: false, connected: false, paused: false },
};
const updates = params.get("updates") === "1" || params.has("updateAll");
const updateAllShot = params.get("updateAll");
const failedRun = { why: "run", status: { mode: "button", current: "0.1.171", available: true, activeTurns: 0, run: { outcome: "rolled-back", from: "0.1.171", at: now - 3 * MIN } } };
const updateView = updateAllShot === "running" ? { running: true, rows: {
  "engines:vps": { phase: "engines-waiting", since: now - MIN, turns: 1 },
  "engines:here": { phase: "updating", since: now - MIN },
  app: { phase: "turns", since: now - MIN, turns: 1 },
} } : updateAllShot === "done" ? { running: true, rows: {
  "engines:vps": { phase: "failed", since: now - 4 * MIN, failure: { why: "engine", engine: "Codex", reason: "npm could not reach the registry" } },
  vps: { phase: "done", since: now - MIN, latest: "0.1.175", version: "0.1.175" },
  lan: { phase: "failed", since: now - MIN, latest: "0.1.175", failure: failedRun },
  "engines:here": { phase: "done", since: now - MIN },
  app: { phase: "restarting", since: now - 10_000 },
} } : updateAllShot === "older" ? { running: false, rows: {
  vps: { phase: "failed", since: now - MIN, latest: "0.1.175", failure: { why: "no-hold" } },
} } : { running: false, rows: {} };
const updateSurvey = {
  servers: [
    { id: "mini", plan: { updates: false, why: "by-hand", current: "0.1.171", latest: "0.1.175", command: "npm install -g openmausbot@0.1.175" } },
    { id: "vps", plan: { updates: true, current: "0.1.170", latest: "0.1.175", activeTurns: 1 },
      engines: [{ driverKind: "claudeAgent", name: "Claude Code", current: "2.1.301", latest: "2.1.319" }, { driverKind: "codex", name: "Codex", current: "0.160.0", latest: "0.167.0" }] },
    { id: "lan", plan: { updates: true, current: "0.1.171", latest: "0.1.175", activeTurns: 0 },
      engines: [{ driverKind: "codex", name: "Codex", current: "0.161.2", latest: "0.167.0" }] },
  ],
  here: [{ driverKind: "geminiAgent", name: "Gemini CLI", current: "0.66.1", latest: "0.67.0" }],
  app: { version: "0.1.182", handoff: false }, view: updateView,
};
const setupShot = params.get("setup");
const SETUP_STEPS = ["connect", "check", "install", "start", "pair"] as const;
const stepsAt = (at: number, last: "running" | "failed" | "done" = "running") =>
  Object.fromEntries(SETUP_STEPS.map((step, index) => [step, index < at ? "done" : index === at ? last : "waiting"])) as InstallView["steps"];
const failCode = params.get("fail") ?? "ssh-auth";
const failAt = failCode.startsWith("ssh-") ? 0 : failCode.startsWith("machine-") ? 1 : ["package", "download"].includes(failCode) ? 2 : 3;
const machine = { user: "ada", os: "Linux", arch: "x86_64", diskMb: 61_440, node: "none", docker: false, installed: null };
const setupViews: Record<string, InstallView> = {
  running: { status: "running", target: "ada@192.168.1.40", name: "Garage NUC", steps: stepsAt(2), detail: "package", machine, notes: [] },
  failed: { status: "failed", target: "ada@192.168.1.40", name: "Garage NUC", steps: stepsAt(failAt, "failed"), ...(failAt >= 1 ? { machine } : {}), notes: [],
    failure: { step: SETUP_STEPS[failAt]!, code: failCode, detail: "npm ERR! code ETIMEDOUT" } },
  done: { status: "done", target: "ada@192.168.1.40", name: "Garage NUC", steps: stepsAt(5), machine, notes: ["linger"], result: { id: "garage", name: "Garage NUC", version: "0.1.193" } },
};
const tunnelParam = params.get("tunnel");
let tunnels: Record<string, TunnelState> = { garage: tunnelParam === "down" ? { state: "down", problem: "unreachable" } : tunnelParam === "connecting" ? { state: "connecting" } : { state: "up" } };
const tunnelListeners = new Set<(view: Record<string, TunnelState>) => void>();
const showTunnel = (id: string, tunnel: TunnelState) => { tunnels = { ...tunnels, [id]: tunnel }; tunnelListeners.forEach((listener) => listener(tunnels)); };
const statusListeners = new Set<() => void>();
let setupView: InstallView = setupViews[setupShot ?? ""] ?? { status: "idle", steps: stepsAt(-1), notes: [] };
const setupListeners = new Set<(view: InstallView) => void>();
const showSetup = (view: InstallView) => { setupView = view; setupListeners.forEach((listener) => listener(view)); return view; };
const sshHosts: SshHost[] = setupShot === "nohosts" ? [] : [
  { name: "studio-mini", hostname: "192.168.1.20", user: "ada", port: 22 },
  { name: "hetzner", hostname: "203.0.113.7", user: "root", port: 22 },
  { name: long ? "raspberry-pi-in-the-garage-next-to-the-router" : "pi", hostname: "pi.local", user: "pi", port: 2222 },
];
const serverInstall = {
  hosts: async () => sshHosts,
  start: async (input: InstallInput) => {
    const begin: InstallView = { status: "running", target: input.target, name: input.name, steps: stepsAt(0), notes: [] };
    SETUP_STEPS.forEach((_step, index) => window.setTimeout(() => showSetup({ ...begin, steps: stepsAt(index), ...(index > 1 ? { machine } : {}), ...(index === 2 ? { detail: "package" as const } : {}) }), index * 1200));
    window.setTimeout(() => {
      showSetup({ ...setupViews.done!, target: input.target, name: input.name || input.target });
      // Main looks at a server again as soon as its setup finishes (server-install-main.mjs watchServers).
      Object.assign(statuses.find((status) => status.id === setupViews.done!.result!.id) ?? {}, { version: setupViews.done!.result!.version, behind: false });
      statusListeners.forEach((listener) => listener());
    }, SETUP_STEPS.length * 1200);
    return showSetup(begin);
  },
  cancel: async () => showSetup({ status: "idle", steps: stepsAt(-1), notes: [] }),
  reconnect: async (id: string) => { showTunnel(id, { state: "connecting" }); window.setTimeout(() => showTunnel(id, { state: "up" }), 4000); return true; },
  uninstall: async (id: string) => { environments.splice(environments.findIndex((entry) => entry.id === id), 1); return { ok: true as const }; },
  onState: (cb: (view: InstallView) => void) => { setupListeners.add(cb); cb(setupView); return () => { setupListeners.delete(cb); }; },
  onTunnels: (cb: (view: Record<string, TunnelState>) => void) => { tunnelListeners.add(cb); cb(tunnels); return () => { tunnelListeners.delete(cb); }; },
};
const ogb = {
  platform: "darwin",
  app: { version: "0.1.180" },
  ...(updates && place === "computer" ? {
    updater: { check: async () => {}, install: async () => {}, onState: (cb: (state: unknown) => void) => { cb({ status: "downloaded", version: "0.1.182", installMode: "restart" }); return () => {}; } },
    updateAll: { survey: async () => updateSurvey, start: async () => updateView, retry: async () => updateView, onState: (cb: (view: unknown) => void) => { cb(updateView); return () => {}; } },
  } : {}),
  ...(place === "computer" ? {
    companion: companionBridge,
    serverInstall,
    exportDiagnostics: async () => "/Users/ada/Desktop/MausBot diagnostics.txt",
    openLogsFolder: async () => ({ folder: "/Users/ada/Library/Logs/OpenMausBot", opened: true }),
    companionAccount: { state: async () => ({ available: true, status: "ready", email: "ada@example.com", ...(retired ? { tunnelRetired: true } : {}) }) },
    ...(homeParam ? { alwaysOnHome: { state: async () => alwaysOnHome, set: async (on: boolean) => Object.assign(alwaysOnHome, { on, openAtLogin: on, awake: on ? "holding" : "off" }) } } : {}),
    environments: { state: async () => ({ localOrigin: "http://127.0.0.1:8799", remote: false, packaged: true, activeId: "local", environments: [...environments] }), status: async () => statuses,
      onStatus: (cb: () => void) => { statusListeners.add(cb); return () => { statusListeners.delete(cb); }; },
      switch: async () => {}, forget: async () => {}, retry: async () => {}, addFromLink: async () => {}, create: async () => ({ ok: true, state: null }), pickDir: async () => ({ ok: false }) },
    computerSharing: { servers: async () => (full ? [{ id: "mini", enabled: true, connected: true, paused: false }] : []) },
    // The one lend switch on a server's card (src/lib/use-lend-computer.ts): the Mac mini lends, the VPS doesn't yet.
    lendComputer: { state: async (id: string | null) => lendViews[id ?? ""] ?? lendViews.vps!, set: async (id: string | null, on: boolean) => (lendViews[id ?? ""] = { ...(lendViews[id ?? ""] as Extract<DesktopLendView, { lendable: true }>), on, connected: on }),
      allowScreen: async (id: string | null) => lendViews[id ?? ""]!, wish: async () => true },
    workspaces: { state: () => new Promise(() => {}), places: () => new Promise(() => {}), homeOffers: async () => (setupShot === "done" ? ["garage"] : params.has("offer") ? [params.get("offer")!] : []), onChanged: () => () => {},
      makeHome: async () => ({ started: true }),
      add: async (how: string, address?: string) => {
        if (how !== "link") return;
        if (!connectOk) return { outcome: "problem", problem: "unreachable", host: hostOf(address ?? "") };
        environments.push({ id: "new-server", kind: "remote", name: "Garage NUC", origin: address ?? "https://maus.example.org" });
        return { outcome: "connected" };
      },
      probe: async (address: string, code?: string) => {
        const parsed = parseServerInput(address, code ?? "");
        if (!parsed.ok) return { outcome: "problem", problem: parsed.problem, host: hostOf(address) };
        if (!connectOk) return { outcome: "problem", problem: "unreachable", host: hostOf(address) };
        const saved = environments.find((entry) => entry.origin && hostOf(entry.origin) === hostOf(address));
        return { outcome: "found", label: saved?.name ?? "Garage NUC", version: "0.1.180", transport: "https" };
      } },
  } : {}),
};
(globalThis as unknown as { ogb: unknown }).ogb = ogb;

const sessions: Array<Record<string, unknown>> = full ? [
  { id: "s-mini", label: "Studio Mac mini", scopes: ["admin", "client"], createdAt: now - 9e8, lastSeenAt: now - 2 * MIN, expiresAt: now + 9e8, audience: "own", pairedAgainAt: now - 2 * MIN },
  { id: "s-air", label: "Ada’s MacBook Air", scopes: ["admin", "client"], createdAt: now - 9e8, lastSeenAt: now - 3 * 60 * MIN, expiresAt: now + 9e8 },
  { id: "s-chrome", label: "Chrome on Windows", scopes: ["client"], createdAt: now - 9e8, lastSeenAt: now - 26 * 60 * MIN, expiresAt: now + 9e8, audience: "guest", reach: "lan" },
  ...(place === "cloud" ? [{ id: "s-phone", label: "Safari on iPhone", scopes: ["admin", "client"], createdAt: now - 9e8, lastSeenAt: now - MIN, expiresAt: now + 9e8 }] : []),
] : [];
let pairingsOpen = 0;
const shareParam = params.get("share");
const shareAddresses = {
  port: 8799, lanAllowed: shareParam !== "none", lanOn: false, lanError: null,
  addresses: shareParam === "none" ? [] : [
    ...(ready && tailscale !== "unshared" ? [{ kind: "tailnet", origin: "http://ada-macbook.tail4c2e.ts.net:8799", open: true }] : []),
    { kind: "lan", origin: "http://192.168.1.23:8799", open: false },
  ],
};
const openLinks: Array<Record<string, unknown>> = params.get("shareLink") === "1" ? [{ id: "p-link", createdAt: now, expiresAt: now + 10 * MIN, scopes: ["admin", "client"], audience: "own", reach: "lan" }] : [];
const BOTS = [
  { id: "b1", name: "Scout", color: "green" }, { id: "b2", name: "Writer", color: "purple" }, { id: "b3", name: "Builder", color: "orange" },
  { id: "b4", name: "Ledger", color: "blue" }, { id: "b5", name: "Helper", color: "pink" },
];
const row = (botId: string, kind: string, computerId: string | null, state: string, extra: object = {}) => ({ botId, kind, computerId, name: null, state, stateAt: state === "unknown" ? null : now - MIN, ...extra });
const botMode = params.get("bots") ?? "full";
const botRows = !full || botMode === "none" ? [] : botMode === "unknown" ? [
  row("b1", "cloud", "cloud:b1", "unknown"), row("b2", "vps", "vps:gpu/omb-b2", "unknown", { vps: { serverId: "vps:gpu", alias: "gpu", container: "omb-b2" } }),
] : [
  row("b1", "local", "local", "ready"), row("b2", "local", "local", "ready"), row("b3", "cloud", "cloud:b3", "asleep"),
  row("b4", "vps", "vps:gpu/omb-b4", "ready", { vps: { serverId: "vps:gpu", alias: "gpu", container: "omb-b4" } }), row("b5", "browser", null, "unknown"),
  ...(ten ? [row("b5", "cloud", "cloud:b5", "ready")] : []),
];
const ANSWERS: Record<string, unknown> = {
  "/api/computers/bots": { now, rows: botRows },
  "/api/auth/session": { kind: "loopback", trust: "owner" },
  "/api/auth/sessions": { sessions, current: null },
  "/api/phones": { phones: full ? [{ key: "k1", registration: { installId: "i1", name: "Ada’s iPhone 16", platform: "ios", appVersion: "2.4.0", timeZone: "UTC", capabilities: { calendar: true, reminders: true, location: true } }, registeredAt: now - 9e8, seen: now - MIN, lastUsedAt: null, online: true, busy: false }] : [] },
  "/api/auth/pairing": { id: "p1", code: "7KQ2-M9XD-H4TP", expiresAt: now + 10 * MIN, url: "http://ada-macbook.tail4c2e.ts.net:8799/pair#code=7KQ2-M9XD-H4TP", hint: null },
};
const config = {
  profile: { name: "Ada", email: "ada@example.com" }, membership: { authority: "local", pairingCodes: true }, managedPolicy: null,
  vps: { configured: full, sshAlias: params.get("vps") === "default" ? "studio-gpu" : "", memoryGb: 8, cpus: 4,
    servers: full ? [{ name: "GPU box", sshAlias: "gpu" }, ...(ten ? [{ name: "Render farm", sshAlias: "farm" }] : [])] : [] },
  ...(place === "cloud" ? { cloudHome: true } : {}),
  ...(params.get("team") === "1" ? { cloudHome: true, team: { id: "t1", name: "Acme" } } : {}),
};
const OFFICE = [
  { id: "nc_head-office01", name: "Head office", sites: ["snipeit.corp:443", "helpdesk.corp:443"], enrolled: true, online: true, reaches: ["snipeit.corp:443", "helpdesk.corp:443"] },
  { id: "nc_warehouse001", name: "Warehouse", sites: ["10.20.0.0/24:443"], enrolled: false, online: false, reaches: null },
];
const OFFICE_INSTALL = { download: "https://acme.mausbot.cloud/network-connector.mjs", run: "node network-connector.mjs --cloud https://acme.mausbot.cloud --code ncc_Q2xh7bTn4kVw9pLs3eRa" };
ANSWERS["/api/config"] = config;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href).pathname;
  if (path === "/api/shared-computers" && place === "cloud" && full) {
    return Response.json({ computers: [], known: [{ id: "l1", name: "Ada’s MacBook Pro", platform: "darwin", online: true, busy: false, lent: true, lastSeenAt: now, lastUsedAt: null, scopes: { folders: 1, terminal: true, screen: true, internet: false, chrome: false } }] });
  }
  if (path === "/api/computers/bots" && botMode === "forbidden") return Response.json({ error: "forbidden" }, { status: 403 });
  if (path === "/api/auth/pairing" && init?.method === "POST") {
    pairingsOpen = 1;
    if (join === "computer") window.setTimeout(() => { pairingsOpen = 0; sessions.push({ id: "s-new", label: "Ada’s Mac Studio", scopes: ["admin", "client"], createdAt: Date.now(), lastSeenAt: Date.now(), expiresAt: Date.now() + 9e8 }); }, 2500);
    return Response.json(ANSWERS["/api/auth/pairing"]);
  }
  if (path.startsWith("/api/auth/pairing/") && init?.method === "DELETE") { pairingsOpen = 0; openLinks.splice(0, openLinks.length, ...openLinks.filter((one) => !path.endsWith(`/${one.id}`))); return Response.json({ ok: true }); }
  if (path === "/api/auth/pairing") return Response.json({ pairings: [...(pairingsOpen ? [{ id: "p1", createdAt: now, expiresAt: now + 10 * MIN, scopes: ["admin", "client"] }] : []), ...openLinks] });
  if (path === "/api/share/addresses") return Response.json(shareAddresses);
  if (path === "/api/share/link" && init?.method === "POST") {
    const body = JSON.parse(String(init.body ?? "{}")) as { address: string; audience: string };
    const lan = body.address.includes("192.168.");
    const link = { id: `p-${openLinks.length + 2}`, createdAt: Date.now(), expiresAt: Date.now() + 10 * MIN, scopes: body.audience === "own" ? ["admin", "client"] : ["client"], audience: body.audience, ...(lan ? { reach: "lan" } : {}) };
    openLinks.push(link);
    return Response.json({ id: link.id, code: "7KQ2-M9XD-H4TP", expiresAt: link.expiresAt, link: `${body.address}/pair#code=7KQ2-M9XD-H4TP`, ...(lan ? { lanOpen: true, lanError: null } : {}) });
  }
  if (path.startsWith("/api/auth/sessions/") && init?.method === "DELETE") { sessions.splice(sessions.findIndex((one) => path.endsWith(`/${one.id}`)), 1); return Response.json({ ok: true }); }
  if (path === "/api/auth/sessions") return Response.json({ sessions, current: null });
  if (path === "/api/network-connectors" && init?.method === "POST") return Response.json({ connector: OFFICE[0], install: OFFICE_INSTALL }, { status: 201 });
  if (path === "/api/network-connectors") return Response.json({ connectors: OFFICE });
  if (path.startsWith("/api/network-connectors/") && path.endsWith("/code")) return Response.json({ connector: OFFICE[1], install: OFFICE_INSTALL });
  if (path in ANSWERS) return Response.json(ANSWERS[path]);
  return Response.json({ error: "not in the preview" }, { status: 404 });
};

const state = { ...initialState, bots: BOTS as never, config: config as never, appSettingsOpen: true, appSettingsSection: (params.get("page") ?? "devices") as "devices" };
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreContext.Provider value={{ state, dispatch: () => {} } as never}>
      <div className="min-h-screen bg-app" />
      <SettingsModal />
    </StoreContext.Provider>
  </StrictMode>,
);

const click = (selector: string) => document.querySelector<HTMLElement>(selector)?.click();
const after = (ms: number, run: () => void) => window.setTimeout(run, ms);
if (params.get("check") === "1") after(900, () => click("[data-network-action]"));
if (updateAllShot === "open") after(900, () => { click("[data-update-all]"); after(200, () => click("[data-update-all-skipped]")); });
if (updateAllShot === "running" || updateAllShot === "done" || updateAllShot === "older") after(900, () => {
  document.querySelector("[data-settings-block=group-computers]")?.scrollIntoView({ block: "start" });
  document.body.dataset.shotReady = "";
});
const select = params.get("select");
if (select) after(900, () => {
  click(`[data-device-node="${select}"]`);
  after(300, () => { document.querySelector("[data-device-actions]")?.closest("[data-device-row]")?.scrollIntoView({ block: "start" }); document.body.dataset.shotReady = ""; });
});
const add = params.get("add");
if (add) after(900, () => { click("[data-add-device]"); if (add !== "choose") after(200, () => click(`[data-add-kind="${add}"]`)); });
if (shareParam === "open" || shareParam === "none") after(900, () => click("[data-share-open]"));
const group = params.get("addGroup");
if (group) after(900, () => click(`[data-add-group="${group}"]`));
const office = params.get("office");
if (office) after(1200, () => {
  const section = document.querySelector("[data-settings-block=office-network]");
  section?.scrollIntoView({ block: "start" });
  if (office === "add") section?.querySelector<HTMLElement>("[data-settings-actions] button")?.click();
  if (office === "install") section?.querySelector<HTMLElement>("[data-office-connector=nc_warehouse001] button")?.click();
  after(400, () => section?.scrollIntoView({ block: "start" }));
});
