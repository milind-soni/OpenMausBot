// The phone link after its companion process dies, through the app's own wiring: companion.mjs as it is, the start, stop
// and recovery parts of main.mjs, and a stand-in for the process, so nothing listens and nothing waits for real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import vm from "node:vm";
import { COMPANION_RESTART_DELAYS_MS, createCompanionRecovery } from "./companion-restart.mjs";
import { createCompanionKeepAwake, reachableForKeepAwake } from "./keep-awake.mjs";
import { startCheckedManagedConnection } from "./managed-companion-start.mjs";

const home = mkdtempSync(join(tmpdir(), "omb-companion-recovery-"));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.OMB_COMPANION_DIR = home;

/** Every stand-in process there has been; `alive` is what a second companion would show up in. */
const children = [];
const alive = () => children.filter((child) => !child.gone).length;
/** False: a new one answers once and dies. */
let comesUp = true;
/** A real process behind the next stand-in, which ignores being asked to end and only goes when that process does. */
let stuck = null;
function fork(_entry, _args, { env }) {
  const child = Object.assign(new EventEmitter(), {
    pid: stuck?.pid ?? 1_000 + children.length,
    gone: false,
    /** What it was forked with; a routes call that arrives changes it. As in the app, an empty variable never
     * arrives, and a companion without one opens Same Wi-Fi. */
    routes: env.OMB_COMPANION_ROUTES || "wifi",
    e2e: null,
    postMessage(message) {
      if (message.type === "e2e") child.e2e = message;
    },
    die(code = 134) {
      if (child.gone) return;
      child.gone = true;
      child.emit("exit", code);
    },
    kill() {
      if (child.pid !== stuck?.pid) setImmediate(() => child.die(0));
    },
  });
  stuck?.once("exit", () => child.die(null));
  children.push(child);
  setImmediate(() => child.emit("spawn"));
  if (!comesUp) queueMicrotask(() => child.die(1));
  return child;
}
globalThis.companionRecoveryTest = { fork, home };
const stub = (source) => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/companion.mjs")) {
      if (specifier === "electron") return stub("const t = globalThis.companionRecoveryTest; export const app = { isPackaged: true, getPath: () => t.home, getAppPath: () => t.home, getVersion: () => '1.0.0' }; export const utilityProcess = { fork: t.fork };");
      if (specifier === "./companion-entry.mjs") return stub("export const resolveCompanionEntry = () => ({ entry: 'companion', execArgv: [] });");
      if (specifier === "./companion-origin-gateway.mjs") return stub("export const createCompanionOriginEndpoint = () => ({ socketPath: 'origin' }); export const cleanupCompanionOriginEndpoint = () => {}; export const companionOriginHealth = async () => true;");
    }
    return next(specifier, context);
  },
});
/** What the control port waits for before it answers: a new process that is still coming up. */
let ready = Promise.resolve();
/** How many routes calls in a row fail. */
let routesFail = 0;
/** The control port of whichever stand-in is alive. */
globalThis.fetch = async (url, { method, body }) => {
  const child = children.findLast((each) => !each.gone);
  await ready;
  if (!child) throw new Error("refused");
  if (method === "PUT" && url.endsWith("/routes")) {
    if (routesFail > 0) {
      routesFail -= 1;
      throw new Error("timed out");
    }
    const { wifi, tailscale } = JSON.parse(body);
    child.routes = [wifi && "wifi", tailscale && "tailscale"].filter(Boolean).join(",") || "none";
  }
  return { ok: true, status: 200, json: async () => ({ pid: child.pid, devices: [], connectedDeviceIds: [], pairing: null }) };
};
const companion = await import("./companion.mjs");

const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const part = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
};
const wiring = [
  part("function decorateDesktopCompanionState(", "function companionLaunchOptions("),
  part("async function startDesktopCompanion(", "const tailnetShare = "),
  part("const companionRecovery = ", "/** Stops advertising the hosted route"),
].join("\n");

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** One launch of the app with the phone link's routes as given and Keep awake on. */
async function launch(routes = { wifi: true, relay: true, https: true }) {
  for (const child of children.splice(0)) child.die(0);
  await companion.stopCompanion();
  comesUp = true;
  routesFail = 0;
  for (const route of ["wifi", "relay", "tailscale", "https"]) await companion.rememberCompanionRoute(route, routes[route] === true);
  companion.rememberCompanionKeepAwake(true);
  const seen = { awake: false, relay: 0, hosted: [], hostedStops: 0, logs: [], delays: [] };
  let waiting = null;
  const context = vm.createContext({
    ...companion,
    desktopShutdownStarted: false,
    companionDesiredThisLaunch: false,
    companionLaunchGeneration: 0,
    refusal: null,
    managedRemoteAccessRefusal: () => context.refusal,
    companionLaunchOptions: () => ({ log: () => {} }),
    createCompanionRecovery: (options) => createCompanionRecovery({
      ...options,
      setTimer: (run, ms) => {
        seen.delays.push(ms);
        return (waiting = { run });
      },
      clearTimer: (timer) => {
        if (waiting === timer) waiting = null;
      },
    }),
    reachableForKeepAwake,
    syncCompanionKeepAwake: createCompanionKeepAwake({
      isStarted: () => seen.awake,
      start: () => {
        seen.awake = true;
        return 1;
      },
      stop: () => (seen.awake = false),
    }),
    phoneLinkRoutes: { touched() {} },
    tailnetShare: { state: () => ({ on: false }), apply: async () => {} },
    companionE2E: { relayToken: null, reconcile: () => (seen.relay += companion.companionRunning() ? 1 : 0) },
    publicManagedCompanionState: () => ({ status: "stopped" }),
    managedCompanionConnector: { stop: async () => (seen.hostedStops += 1) },
    managedCompanionTunnelAccess: () => ({ endpoint: "https://phone.example" }),
    secureCredentials: {},
    companionAccountService: { checkStoredAddress: async () => {} },
    startCheckedManagedConnection,
    startManagedCompanionConnection: async () => seen.hosted.push(companion.companionOriginTarget()?.pid),
    slog: (line) => seen.logs.push(line),
  });
  vm.runInContext(`${wiring}\nObject.assign(globalThis, { startDesktopCompanion, stopDesktopCompanion, desktopCompanionState, companionRecovery });`, context);
  await context.startDesktopCompanion({ waitForHosted: false, remember: false });
  await settle();
  assert.equal(alive(), 1);
  assert.equal(seen.awake, true);
  return {
    app: context,
    seen,
    waiting: () => waiting !== null,
    crash: async () => {
      children.at(-1).die();
      await settle();
    },
    /** The wait runs out. */
    elapse: async () => {
      const due = waiting;
      waiting = null;
      due?.run();
      for (let i = 0; i < 5; i++) await settle();
    },
  };
}

test("a crashed companion comes back with its hosted address and relay, and the computer stays awake throughout", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  await crash();
  assert.deepEqual([alive(), waiting(), seen.awake, seen.hostedStops], [0, true, true, 1]);
  const down = await app.desktopCompanionState();
  assert.equal(down.enabled, false);
  assert.match(down.error, /stopped unexpectedly/);
  assert.equal(seen.awake, true, "reading the state while a restart waits keeps the hold");
  await elapse();
  assert.deepEqual([alive(), seen.awake, seen.relay], [1, true, 1]);
  assert.deepEqual(seen.hosted, [1_000, 1_001], "the hosted address points at the new process");
  assert.equal(app.companionDesiredThisLaunch, true);
  const up = await app.desktopCompanionState();
  assert.deepEqual([up.enabled, up.error], [true, undefined]);
});

test("the state still says why while the new process comes up", async () => {
  const { app, crash, elapse } = await launch();
  await crash();
  let up;
  ready = new Promise((resolve) => (up = resolve));
  await elapse();
  const { error } = await app.desktopCompanionState();
  up();
  assert.equal(alive(), 1);
  assert.match(String(error), /stopped unexpectedly/);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal((await app.desktopCompanionState()).error, undefined);
});

test("a companion that keeps dying is given up on: the computer may sleep, and the state says why", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  for (let i = 0; i < COMPANION_RESTART_DELAYS_MS.length; i++) {
    await crash();
    await elapse();
    assert.equal(alive(), 1);
  }
  await crash();
  assert.deepEqual(seen.delays, [...COMPANION_RESTART_DELAYS_MS]);
  assert.deepEqual([alive(), waiting(), seen.awake, app.companionDesiredThisLaunch], [0, false, false, false]);
  assert.match((await app.desktopCompanionState()).error, /stopped unexpectedly/);
  // Turning it on again is a fresh start with every attempt back.
  await app.startDesktopCompanion({ waitForHosted: false });
  assert.deepEqual([alive(), seen.awake], [1, true]);
  await crash();
  assert.equal(seen.delays.at(-1), COMPANION_RESTART_DELAYS_MS[0]);
});

test("a companion that will not start again is given up on with its own message", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  comesUp = false;
  await crash();
  for (let i = 0; i < COMPANION_RESTART_DELAYS_MS.length; i++) {
    assert.equal(seen.awake, true);
    await elapse();
  }
  assert.deepEqual([alive(), waiting(), seen.awake], [0, false, false]);
  assert.match((await app.desktopCompanionState()).error, /could not start/);
});

test("turning the phone link off during the wait ends it", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  await crash();
  await app.stopDesktopCompanion();
  assert.deepEqual([waiting(), seen.awake], [false, false]);
  await elapse();
  const state = await app.desktopCompanionState();
  assert.deepEqual([children.length, state.enabled, state.error], [1, false, undefined]);
});

test("turning it on during the wait starts one companion, not two", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  await crash();
  await app.startDesktopCompanion({ waitForHosted: false });
  assert.equal(waiting(), false);
  await elapse();
  assert.deepEqual([children.length, alive(), seen.awake], [2, 1, true]);
});

test("turning it off, or on, while the restart is starting leaves what the person chose", async () => {
  for (const [choose, expected] of [["stopDesktopCompanion", 0], ["startDesktopCompanion", 1]]) {
    const { app, seen, crash, elapse } = await launch();
    await crash();
    const restarting = elapse();
    assert.equal(app.companionRecovery.active, true);
    await app[choose]({ waitForHosted: false });
    await restarting;
    await settle();
    assert.deepEqual([alive(), seen.awake, app.companionDesiredThisLaunch], [expected, expected === 1, expected === 1], choose);
    assert.equal(app.companionRecovery.active, false);
  }
});

test("quitting during the wait starts nothing", async () => {
  const { app, seen, crash, elapse } = await launch();
  await crash();
  app.desktopShutdownStarted = true;
  await elapse();
  assert.deepEqual([children.length, seen.awake], [1, false]);
  // Quit's own stop, when it comes first.
  const second = await launch();
  await second.crash();
  second.app.desktopShutdownStarted = true;
  await second.app.stopDesktopCompanion({ remember: false });
  assert.equal(second.waiting(), false);
  assert.equal(second.seen.awake, false);
});

test("a policy that refuses the phone link ends the wait", async () => {
  const { app, seen, crash, elapse, waiting } = await launch();
  await crash();
  app.refusal = "Turned off by your team.";
  await elapse();
  assert.deepEqual([children.length, waiting(), seen.awake], [1, false, false]);
  const second = await launch();
  second.app.refusal = "Turned off by your team.";
  await second.crash();
  assert.deepEqual([second.waiting(), second.seen.awake, second.app.companionDesiredThisLaunch], [false, false, false]);
});

test("every way in turned off during the wait ends it, and the state is off rather than failed", async () => {
  const { app, seen, crash, elapse } = await launch({ wifi: true });
  await crash();
  await companion.rememberCompanionRoute("wifi", false);
  await elapse();
  const state = await app.desktopCompanionState();
  assert.deepEqual([children.length, seen.awake, state.error], [1, false, undefined]);
});

test("signed out, with no relay or hosted address, the local routes still come back", async () => {
  const { app, seen, crash, elapse } = await launch({ wifi: true, tailscale: true });
  app.managedCompanionTunnelAccess = () => null;
  await crash();
  await elapse();
  assert.deepEqual([alive(), seen.awake], [1, true]);
  const { routes } = await app.desktopCompanionState();
  assert.deepEqual([routes.wifi.on, routes.tailscale.on, routes.relay.on, routes.https.on], [true, true, false, false]);
});

/** Runs `begin` with the new process still coming up, `change` meanwhile, and then lets it answer. */
async function whileStarting(begin, change) {
  let up;
  ready = new Promise((resolve) => (up = resolve));
  const started = begin();
  for (let i = 0; i < 3; i++) await settle();
  try {
    await change();
  } finally {
    up();
  }
  await started;
}
/** Two ways a companion starts with ways in already on. */
const STARTS = {
  "a restart after a crash": async ({ crash, elapse }) => {
    await crash();
    return elapse;
  },
  "a start by hand": async ({ app }) => {
    await app.stopDesktopCompanion({ remember: false });
    return () => app.startDesktopCompanion({ waitForHosted: false, remember: false });
  },
};
/** Main's own: the relay's configuration follows the Anywhere switch, and reaches a running companion only. */
const relayMessage = () => ({ type: "e2e", relay: companion.companionRouteOn("relay") });

test("Start leaves a way in off that was switched off while the companion came up, and turns the others on", async () => {
  const { app } = await launch({ wifi: true });
  await app.stopDesktopCompanion({ remember: false });
  await whileStarting(() => app.startDesktopCompanion({ waitForHosted: false }), () => companion.rememberCompanionRoute("wifi", false));
  assert.deepEqual([companion.companionRouteOn("wifi"), companion.companionRouteOn("relay"), children.at(-1).routes], [false, true, "none"]);
});

for (const [name, prepare] of Object.entries(STARTS)) {
  test(`${name}: ways in switched off while it comes up are off in the new companion`, async (t) => {
    companion.setCompanionE2EHooks({ initialMessage: relayMessage });
    t.after(() => companion.setCompanionE2EHooks({ initialMessage: () => null }));
    const run = await launch({ wifi: true, tailscale: true, relay: true });
    const begin = await prepare(run);
    await whileStarting(begin, async () => {
      assert.deepEqual([children.at(-1).routes, children.at(-1).e2e.relay], ["wifi,tailscale", true]);
      await companion.rememberCompanionRoute("wifi", false);
      await companion.rememberCompanionRoute("relay", false);
    });
    assert.deepEqual([children.length, alive(), children.at(-1).routes, children.at(-1).e2e.relay], [2, 1, "tailscale", false]);
  });

  test(`${name}: a companion that cannot be told a way in is off is ended, and the next one has it off`, async () => {
    const run = await launch({ wifi: true, tailscale: true });
    const begin = await prepare(run);
    await whileStarting(begin, async () => {
      await companion.rememberCompanionRoute("wifi", false);
      routesFail = Infinity;
    });
    for (const until = Date.now() + 20_000; alive() && Date.now() < until; ) await settle();
    await settle();
    assert.deepEqual([children.length, alive(), run.waiting()], [2, 0, true], "nothing keeps the route open");
    await run.elapse();
    assert.deepEqual([children.length, alive(), children.at(-1).routes], [3, 1, "tailscale"]);
  });
}

test("a companion started with only Anywhere on does not open Same Wi-Fi, by hand or after a crash", async () => {
  const { crash, elapse } = await launch({ relay: true });
  assert.equal(children[0].routes, "none");
  await crash();
  await elapse();
  assert.deepEqual([children.length, alive(), children[1].routes], [2, 1, "none"]);
});

test("a way in switched off on a running companion is off, even when telling it fails at first or for good", async () => {
  await launch({ wifi: true, tailscale: true });
  routesFail = 2;
  await companion.rememberCompanionRoute("wifi", false);
  assert.deepEqual([children.length, alive(), children[0].routes], [1, 1, "tailscale"]);
  routesFail = Infinity;
  await companion.rememberCompanionRoute("tailscale", false);
  assert.equal(alive(), 0);
});

test("a companion that cannot be told a way in is on is left running", async () => {
  await launch({ wifi: true });
  routesFail = Infinity;
  await companion.rememberCompanionRoute("tailscale", true, { name: "mac.tail.ts.net" });
  assert.deepEqual([children.length, alive(), children[0].routes], [1, 1, "wifi"]);
});

test("a stuck companion that ignores the request to end is ended anyway", async (t) => {
  stuck = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => {
    stuck.kill("SIGKILL");
    stuck = null;
  });
  await launch({ wifi: true, tailscale: true });
  routesFail = Infinity;
  await companion.rememberCompanionRoute("wifi", false);
  assert.deepEqual([alive(), companion.companionRunning()], [0, false]);
});
