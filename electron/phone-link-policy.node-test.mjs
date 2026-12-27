// An organization turns remote access off while the phone link runs, through the app's own wiring: the organization
// client asking a stand-in Admin, companion.mjs as it is, and the parts of main.mjs that start, stop and show the phone
// link. Only the companion process is a stand-in, so nothing listens.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import vm from "node:vm";
import { autoStartCompanion } from "./companion-autostart.mjs";
import { createCompanionKeepAwake, reachableForKeepAwake } from "./keep-awake.mjs";
import { startCheckedManagedConnection } from "./managed-companion-start.mjs";
import { createManagedDesktopClient } from "./managed-desktop.mjs";
import { createPhoneLinkPolicy } from "./phone-link-policy.mjs";

const REFUSAL = "Example company does not allow remote access to this computer.";
const home = mkdtempSync(join(tmpdir(), "omb-phone-link-policy-"));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.OMB_COMPANION_DIR = home;
const devicesFile = join(home, "devices.json");
const PHONES = JSON.stringify({ devices: [{ id: "phone-1", name: "Phone", tokenHash: "fixture" }] });

const children = [];
const alive = () => children.filter((child) => !child.gone).length;
globalThis.phoneLinkPolicyTest = {
  home,
  fork() {
    const child = Object.assign(new EventEmitter(), { pid: 1_000 + children.length, gone: false, postMessage() {} });
    child.kill = () => setImmediate(() => {
      if (child.gone) return;
      child.gone = true;
      child.emit("exit", 0);
    });
    children.push(child);
    return child;
  },
};
const stub = (source) => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/companion.mjs")) {
      if (specifier === "electron") return stub("const t = globalThis.phoneLinkPolicyTest; export const app = { isPackaged: true, getPath: () => t.home, getAppPath: () => t.home, getVersion: () => '1.0.0' }; export const utilityProcess = { fork: t.fork };");
      if (specifier === "./companion-entry.mjs") return stub("export const resolveCompanionEntry = () => ({ entry: 'companion', execArgv: [] });");
      if (specifier === "./companion-origin-gateway.mjs") return stub("export const createCompanionOriginEndpoint = () => ({ socketPath: 'origin' }); export const cleanupCompanionOriginEndpoint = () => {}; export const companionOriginHealth = async () => true;");
    }
    return next(specifier, context);
  },
});
/** What a new process waits for before it answers. */
let ready = Promise.resolve();
globalThis.fetch = async () => {
  const child = children.findLast((each) => !each.gone);
  await ready;
  if (!child) throw new Error("refused");
  return { ok: true, status: 200, json: async () => ({ pid: child.pid, connectedDeviceIds: [], pairing: null, ...JSON.parse(PHONES) }) };
};
const companion = await import("./companion.mjs");

const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const part = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
};
const wiring = [
  part("function decorateDesktopCompanionState(", "function companionLaunchOptions("),
  part("async function startDesktopCompanion(", "const tailnetShare = "),
  part("function managedRemoteAccessRefusal(", 'ipcMain.handle("companion:start"'),
  `globalThis.onState = ${part("state => {\n      if (state.status ===", "const lost =")} };`,
  `globalThis.launched = () => { ${part("void managedDesktop.whenRestored().then(", " }\n")} startPairedPhoneLink(); };`,
  "Object.assign(globalThis, { startDesktopCompanion, stopDesktopCompanion, desktopCompanionState });",
].join("\n");

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
const ids = { deviceId: "11111111-1111-4111-8111-111111111111", organizationId: "22222222-2222-4222-8222-222222222222", email: "person@example.test" };
const policy = (remoteAccess, version = 1) => ({ version, companyModelsOnly: false, allowedEngines: "all", mcp: { allowCustom: true, allowlist: [] }, computers: { thisComputer: true, localVm: true, box: true, vps: true }, remoteAccess });

/** One launch of an app signed in to an organization. `admin.answer` is what the portal says next; `saved` the policy on
 * disk; `stored`, the whole sign-in an earlier launch left there. */
async function launch(t, { routes = { wifi: true, relay: true, tailscale: true, https: true }, phones = PHONES, saved = true, answer = policy(saved), read, stored } = {}) {
  await companion.stopCompanion();
  await settle();
  children.length = 0;
  ready = Promise.resolve();
  writeFileSync(devicesFile, phones);
  for (const route of ["wifi", "relay", "tailscale", "https"]) await companion.rememberCompanionRoute(route, routes[route] === true);
  companion.rememberCompanionKeepAwake(true);
  const grant = { portalOrigin: "https://company.example.test", token: `omd_${"a".repeat(43)}`, expiresAt: Date.now() + 86_400_000, ...ids };
  const admin = { answer, later: 0, grant: stored === undefined ? { ...grant, policy: { ...policy(saved), organizationName: "Example company" } } : stored };
  const seen = { awake: false, share: false, hosted: false, logs: [] };
  const managedDesktop = createManagedDesktopClient({
    platform: "linux", deviceName: "Fixture", openBrowser: async () => {}, applyConnection: async () => {},
    store: { read: read ?? (async () => admin.grant), write: async (value) => void (admin.grant = value) },
    now: () => Date.now() + admin.later,
    onState: (state) => context.onState(state),
    fetch: async (url, options) => {
      if (url.endsWith("/api/public/config")) return Response.json({ desktopContractVersion: 1, capabilities: {} });
      if (options.method === "DELETE") return Response.json({ ok: true });
      if (typeof admin.answer === "function") return admin.answer();
      return Response.json({ desktopContractVersion: 1, modelAccessToken: `omg_${"b".repeat(43)}`, device: { id: ids.deviceId, organizationId: ids.organizationId, email: ids.email, revokedAt: null, expiresAt: grant.expiresAt },
        organization: { id: ids.organizationId, name: "Example company" }, providers: [], ...(admin.answer ? { policy: admin.answer } : {}) });
    },
  });
  t.after(() => managedDesktop.close());
  let shareAllowed;
  const context = vm.createContext({
    ...companion, managedDesktop, autoStartCompanion, createPhoneLinkPolicy, reachableForKeepAwake, startCheckedManagedConnection,
    desktopShutdownStarted: false, desktopRemoteAccess: null, serverReady: true,
    companionDesiredThisLaunch: false, companionLaunchGeneration: 0, companyBackupController: null,
    companionRecovery: { active: false, cancel() {} },
    companionLaunchOptions: () => ({ log: () => {} }),
    syncCompanionKeepAwake: createCompanionKeepAwake({ isStarted: () => seen.awake, start: () => ((seen.awake = true), 1), stop: () => (seen.awake = false) }),
    phoneLinkRoutes: { touched() {} },
    // The share follows the policy a moment later than the phone link, as ending `tailscale serve` does.
    tailnetShare: {
      state: () => ({ on: seen.share }),
      apply: async () => {},
      recheck: async () => {
        const allowed = managedDesktop.policyKnown() && managedDesktop.policy()?.remoteAccess !== false;
        if (allowed === shareAllowed) return;
        shareAllowed = allowed;
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
        seen.share = allowed && routes.share === true;
      },
    },
    companionE2E: { relayToken: null, reconcile() {} },
    publicManagedCompanionState: () => ({ status: "stopped" }),
    managedCompanionConnector: { stop: async () => (seen.hosted = false) },
    managedCompanionTunnelAccess: () => ({ endpoint: "https://phone.example" }),
    secureCredentials: {}, companionAccountService: { checkStoredAddress: async () => {} },
    startManagedCompanionConnection: async () => (seen.hosted = companion.companionOriginTarget() !== null),
    slog: (line) => seen.logs.push(line),
  });
  vm.runInContext(wiring, context);
  const starting = managedDesktop.start();
  context.launched();
  await starting;
  await settle();
  return {
    app: context, admin, seen, client: managedDesktop,
    /** The next minute's check. */
    check: async (next) => {
      if (next !== undefined) admin.answer = next;
      await managedDesktop.refresh();
      await settle();
    },
  };
}
const routesOn = () => Object.entries(companion.companionSettings().routes).filter(([, route]) => route.on).map(([name]) => name).sort();

test("remote access turned off by the policy stops a running phone link, its hosted address and keep awake", async (t) => {
  const { app, seen, check } = await launch(t);
  assert.deepEqual([alive(), seen.hosted, seen.awake], [1, true, true]);
  await check(policy(false, 2));
  assert.deepEqual([alive(), seen.hosted, seen.awake, app.companionDesiredThisLaunch], [0, false, false, false]);
  const state = await app.desktopCompanionState();
  assert.deepEqual([state.enabled, state.error, state.devices.length], [false, REFUSAL, 1]);
  assert.deepEqual(routesOn(), ["https", "relay", "tailscale", "wifi"], "what the person set stays saved");
  await assert.rejects(app.startDesktopCompanion(), { message: REFUSAL });
  await check();
  assert.equal(children.length, 1, "nothing starts it while the policy stays off");
});

test("allowed again, it comes back as the person had it, with the same paired phones", async (t) => {
  const { app, seen, check } = await launch(t, { routes: { wifi: true, https: true } });
  await check(policy(false, 2));
  assert.equal(alive(), 0);
  await check(policy(true, 3));
  assert.deepEqual([alive(), children.length, seen.hosted, seen.awake], [1, 2, true, true]);
  assert.deepEqual(routesOn(), ["https", "wifi"]);
  assert.equal(readFileSync(devicesFile, "utf8"), PHONES);
  assert.equal((await app.desktopCompanionState()).error, undefined);
  await check(policy(false, 4));
  assert.equal(alive(), 0, "and a second time off stops it again");
});

/** The ways a policy stops applying without the company's answer allowing remote access. `kept`: the sign-in on disk
 * still holds the old policy, so the next launch starts with that. */
const GONE = {
  "the portal answers 401": { go: ({ check }) => check(() => Response.json({ error: "no" }, { status: 401 })), kept: true },
  "the portal answers 403": { go: ({ check }) => check(() => Response.json({ error: "no" }, { status: 403 })), kept: true },
  "the sign-in runs out while offline": { go: ({ admin, check }) => { admin.later = 2 * 86_400_000; return check(() => { throw new Error("offline"); }); } },
  "the person disconnects the organization": { go: async ({ client }) => { await client.disconnect(); await settle(); } },
  "the answer has no policy in it": { go: ({ check }) => check(null) },
};

for (const [name, { go, kept = false }] of Object.entries(GONE)) {
  test(`${name}: a phone link the policy stopped stays down until the person starts it`, async (t) => {
    const run = await launch(t);
    const { app, client, check } = run;
    await check(policy(false, 2));
    await go(run);
    await client.refresh();
    await settle();
    assert.deepEqual([client.policy(), children.length, alive()], [null, 1, 0], "nothing starts it");
    const state = await app.desktopCompanionState();
    assert.deepEqual([state.enabled, state.error, routesOn().length], [false, undefined, 4], "off, and no longer the company's doing");
    await app.startDesktopCompanion();
    assert.equal(alive(), 1, "the person can");
  });

  test(`${name}: a phone link that runs keeps running`, async (t) => {
    const run = await launch(t);
    await go(run);
    assert.deepEqual([run.client.policy(), children.length, alive(), run.seen.awake], [null, 1, 1, true]);
  });

  test(`${name}: the next launch ${kept ? "still has the saved policy, so nothing starts" : "has no policy, so the phone link starts"}`, async (t) => {
    const run = await launch(t);
    await run.check(policy(false, 2));
    await go(run);
    const { later, grant, answer } = run.admin;
    run.client.close();
    const again = await launch(t, { stored: later ? { ...grant, expiresAt: Date.now() - 1 } : grant, answer });
    assert.equal(alive(), kept ? 0 : 1);
    if (kept) await again.app.startDesktopCompanion();
    assert.equal(alive(), 1);
  });
}

test("the policy gone and back again: off stops a phone link the person started meanwhile, allowed brings one back", async (t) => {
  for (const name of ["the portal answers 401", "the portal answers 403", "the answer has no policy in it"]) {
    const run = await launch(t);
    await run.check(policy(false, 2));
    await GONE[name].go(run);
    await run.app.startDesktopCompanion();
    assert.equal(alive(), 1, name);
    await run.check(policy(false, 3));
    assert.equal(alive(), 0, name);
    await GONE[name].go(run);
    assert.equal(alive(), 0, name);
    await run.check(policy(true, 4));
    assert.equal(alive(), 1, name);
  }
});

test("started by hand while no server was ready to bring it back, it stops at the next off", async (t) => {
  const { app, check } = await launch(t);
  await check(policy(false, 2));
  app.serverReady = false;
  await check(policy(true, 3));
  assert.equal(alive(), 0);
  await app.startDesktopCompanion();
  assert.equal(alive(), 1);
  await check(policy(false, 4));
  assert.equal(alive(), 0);
});

test("allowed again after the person started it by hand, it is left as it runs", async (t) => {
  const { app, check } = await launch(t);
  await check(policy(false, 2));
  await check(null);
  await app.startDesktopCompanion();
  await check(policy(true, 3));
  assert.deepEqual([children.length, alive()], [2, 1]);
});

test("a phone link the person had off, or with nothing paired, stays off when remote access is allowed again", async (t) => {
  for (const options of [{ routes: {} }, { phones: '{"devices":[]}' }]) {
    const { app, check } = await launch(t, options);
    assert.equal(alive(), 0);
    await check(policy(false, 2));
    assert.equal((await app.desktopCompanionState()).error, options.routes ? undefined : REFUSAL);
    await check(policy(true, 3));
    assert.equal(children.length, 0);
  }
});

test("turned off by the person while the policy is off, it stays off", async (t) => {
  const { app, check } = await launch(t);
  await check(policy(false, 2));
  await app.stopDesktopCompanion();
  await check(policy(true, 3));
  assert.deepEqual([children.length, routesOn()], [1, []]);
});

test("a policy that can't be fetched keeps the last one, whichever it was", async (t) => {
  const failures = [
    () => { throw new Error("offline"); },
    () => Response.json({ error: "busy" }, { status: 500 }),
    () => new Response("not json"),
    () => new Response("<h1>Forbidden</h1>", { status: 403 }),
    () => Response.json({ code: "admin_license_expired" }, { status: 503 }),
    { ...policy(false), remoteAccess: "perhaps" },
  ];
  const allowed = await launch(t);
  for (const failure of failures) await allowed.check(failure);
  assert.deepEqual([alive(), children.length], [1, 1], "a phone link that was allowed is never cut off");
  const refused = await launch(t, { saved: false });
  for (const failure of failures) await refused.check(failure);
  assert.equal(children.length, 0, "one that was refused does not come back");
});

test("a saved policy that can't be read yet does not cut the phone link off; once read it applies", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let locked = true;
  let saved;
  const { client, admin } = await launch(t, { read: async () => {
    if (locked) throw new Error("The keychain is locked.");
    return saved;
  } });
  assert.deepEqual([alive(), client.policyKnown()], [1, false]);
  locked = false;
  saved = { ...admin.grant, policy: { ...policy(false), organizationName: "Example company" } };
  admin.answer = () => { throw new Error("offline"); };
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(alive(), 0);
});

test("a launch with remote access off starts nothing, and starts the phone link once it is allowed", async (t) => {
  const { check, seen } = await launch(t, { saved: false });
  assert.deepEqual([children.length, seen.awake], [0, false]);
  await check(policy(true, 2));
  assert.equal(alive(), 1);
});

test("a policy lifted by the first answer after launch starts the phone link the saved one kept off", async (t) => {
  await launch(t, { saved: false, answer: policy(true, 2) });
  assert.equal(alive(), 1);
});

test("a phone link still coming up when remote access goes off does not stay up", async (t) => {
  const { app, check, seen } = await launch(t);
  await app.stopDesktopCompanion({ remember: false });
  let up;
  ready = new Promise((resolve) => (up = resolve));
  const starting = app.startDesktopCompanion({ waitForHosted: false, remember: false });
  await check(policy(false, 2));
  assert.equal(alive(), 1);
  up();
  await starting;
  await settle();
  assert.deepEqual([alive(), seen.awake, seen.hosted, app.companionDesiredThisLaunch], [0, false, false, false]);
});

test("a start the policy interrupted is not tried again once the policy is only gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { app, check } = await launch(t);
  await app.stopDesktopCompanion({ remember: false });
  let up;
  ready = new Promise((resolve) => (up = resolve));
  app.launched();
  await settle();
  const started = children.length;
  await check(policy(false, 2));
  up();
  await settle();
  assert.equal(alive(), 0);
  await check(null);
  // Past every delay the start at launch waits before it tries again.
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30_000);
    await settle();
  }
  assert.deepEqual([children.length, alive()], [started, 0]);
  await app.startDesktopCompanion();
  assert.equal(alive(), 1, "the person still can");
});

test("allowed again while no server is ready, it comes back on a later check; quitting, it does not", async (t) => {
  const { app, check } = await launch(t);
  await check(policy(false, 2));
  app.serverReady = false;
  await check(policy(true, 3));
  assert.equal(alive(), 0);
  app.serverReady = true;
  await check();
  assert.equal(alive(), 1);
  await check(policy(false, 4));
  app.desktopShutdownStarted = true;
  await check(policy(true, 5));
  assert.equal(alive(), 0);
});

test("a Tailscale share that closes with the policy lets go of keep awake too", async (t) => {
  const { check, seen } = await launch(t, { routes: { tailscale: true, share: true } });
  assert.deepEqual([seen.share, seen.awake], [true, true]);
  await check(policy(false, 2));
  assert.deepEqual([alive(), seen.share, seen.awake], [0, false, false]);
});

test("a stop that fails is tried again on the next check", async () => {
  const logs = [];
  let remoteAccess = false;
  let stops = 0;
  let resumes = 0;
  const follower = createPhoneLinkPolicy({
    policy: () => ({ remoteAccess }),
    stop: async () => { if (++stops === 1) throw new Error("busy"); },
    resume: () => void (resumes += 1),
    log: (line) => logs.push(line),
  });
  for (let i = 0; i < 3; i++) await follower.recheck();
  assert.equal(stops, 2);
  assert.ok(logs.includes("phone link: could not stop for the policy: busy"));
  remoteAccess = true;
  await Promise.all([follower.recheck(), follower.recheck()]);
  assert.equal(resumes, 1);
});
