// main.mjs's own words for the calls bridge, run with the real modules it hands them to: which page may be asked whether
// its owner needs no approved Mac. Electron itself is stood in for; no window opens.
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { cloudPageSenderAllowed, myCloudOrigin, withCloudHome } from "./cloud-home.mjs";
import { otherOwnClouds, ownCloud } from "./cloud-list.mjs";
import environments from "./environments.cjs";
import { installRoomSpeech } from "./room-speech-main.mjs";

const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(from, to) {
  const start = main.indexOf(from), end = main.indexOf(to, start);
  assert.ok(start > 0 && end > start, from);
  return main.slice(start, end);
}
const wiring = between("const talk = installTalk({", 'ipcMain.handle("companion:state"');
const pages = between("function myCloud() {", "const updaterPageOffered =");
/** How the home window opens a place (its `go`): My Cloud as home, and the window of another Cloud of the person's own. */
const opening = between("function activateCloud(origin) {", "// Per-server microphone consent");

const MY_CLOUD = "https://omb-u-mine.example.test", SECOND = "https://omb-u-second.example.test", STUDIO = "https://studio.example.test",
  LINKED = "https://linked.example.test", TEAM = "https://omb-u-team.example.test";
const yes = { kind: "session", via: "cookie", cloudHome: true, id: "session", scopes: ["admin", "client"], speechApproval: "none" };
const listed = (origin, more = {}) => ({ id: origin, origin, primary: false, teamId: null, role: "owner", ...more });
const clouds = [listed(MY_CLOUD, { primary: true }), listed(SECOND), listed(LINKED, { managed: false }), listed(TEAM, { teamId: "team-acme" })];
const signedIn = { checkoutDone() {}, homeTarget: () => ({ origin: MY_CLOUD }), state: () => ({ status: "connected", account: { id: "a1" }, clouds }),
  isOwnCloud: origin => clouds.some(cloud => ownCloud(cloud) && cloud.origin === origin) };

/** The Mac app with `origin` open in its window, where every server claims its owner needs no approval. `open`: what the
 * home window runs to open it; without it, `origin` is a server the person added themselves. */
function app(origin, { account = signedIn, remembered = null, open } = {}) {
  const handlers = new Map(), approvals = [], questions = [], started = [];
  const cookie = { domain: new URL(origin).hostname, name: "omb_session_443_x", value: "first" };
  const page = Object.assign(new EventEmitter(), {
    mainFrame: { url: `${origin}/app` }, isFocused: () => true, isDestroyed: () => false, getURL: () => `${origin}/app`, send() {},
    session: { cookies: Object.assign(new EventEmitter(), { get: async () => [cookie] }), fetch: async (url, init) => {
      if (url.endsWith("/api/auth/session")) { questions.push(url); return Response.json(yes); }
      const { threadId } = JSON.parse(init.body), audience = "a".repeat(64);
      return Response.json(url.includes("/api/bots/") ? { botId: "room", threadId, name: "Ana", audience, people: [] }
        : { id: "room", threadId, name: "Team", meetingId: "meeting-one", audience, members: [{ id: "bot", name: "Ana" }], people: [] });
    } },
  });
  const window = { isFocused: () => true, isDestroyed: () => false };
  const local = { id: environments.LOCAL_ID, name: "This computer", kind: "local" };
  const names = { environmentsState: open ? { environments: [local], activeId: local.id } : { environments: [local, { id: "added", name: "Studio", kind: "remote", origin }], activeId: "added" },
    persistEnvironments: next => { names.environmentsState = next; }, withActive: environments.withActive, withOwnCloud: environments.withOwnCloud, withCloudHome,
    randomUUID: () => "saved", cloudLook: { pending: () => null }, rememberedHome: remembered, cloudAccount: account, mainWindow: window,
    desktopRemoteAccess: null, desktopShutdownStarted: false, placePage: () => page, senderIsLocal: () => false, rendererOrigin: () => "http://127.0.0.1:18799",
    myCloudOrigin, cloudPageSenderAllowed, otherOwnClouds, activeEnvironment: environments.activeEnvironment, workspaceSenderAllowed: environments.workspaceSenderAllowed,
    placeSwitch: { target: () => null, turn: () => 1 }, nativeT: key => key, dialog: { showMessageBox: async () => ({ response: 1 }) },
    Tray: class { setTitle() {} setContextMenu() {} destroy() {} }, Menu: { buildFromTemplate: items => items },
    createMacEnrollment: () => async () => { approvals.push(origin); throw new Error("not approved"); },
    installTalk: ({ roomSpeech, dialog, t }) => installRoomSpeech({ ...roomSpeech, dialog, t, nativeImage: { createEmpty: () => null },
      ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) }, speech: { busy: () => false, start: sink => started.push(sink), stop() {} } }) };
  // The rest of the talk shortcut's own options, which a call doesn't use.
  const unused = new Proxy(function unused() {}, { get: (_target, name) => name === Symbol.toPrimitive ? () => "" : unused, apply: () => unused });
  const context = vm.createContext(new Proxy(names, { has: () => true, get: (target, name) => name in target ? target[name] : name in globalThis ? globalThis[name] : unused }));
  vm.runInContext(`(() => { ${wiring}\n${pages}\n${opening}\n${open ?? ""} })()`, context);
  assert.equal(environments.activeEnvironment(names.environmentsState).origin, origin);
  const call = (action, senderFrame = page.mainFrame) => handlers.get("room-speech:call")({ sender: page, senderFrame }, action, "1234567890abcdef", "room", "task", undefined, "meeting-one");
  return { call, approvals, questions, started };
}

for (const action of ["begin", "direct"]) {
  for (const [name, origin, known] of [
    ["My Cloud as home", MY_CLOUD, { open: `activateCloud("${MY_CLOUD}")` }],
    ["My Cloud remembered for this account, before the Admin answers", MY_CLOUD, { account: { ...signedIn, homeTarget: () => null, isOwnCloud: () => false }, remembered: { accountId: "a1", origin: MY_CLOUD } }],
    ["the window of another Cloud of the person's own", SECOND, { open: `activatePlace({ kind: "own", id: "second", name: "Second", origin: "${SECOND}" })` }],
  ]) {
    test(`${name} opens the microphone with no emailed code: ${action}`, async () => {
      const { call, approvals, questions, started } = app(origin, known);
      assert.equal(await call(action), true);
      assert.equal(await call("listen"), true);
      assert.deepEqual(approvals, []);
      assert.deepEqual(questions, [`${origin}/api/auth/session`]);
      assert.equal(started.length, 1);
    });
  }

  for (const [name, origin, known] of [
    ["another server that claims to be the owner's Cloud", STUDIO, {}],
    ["a self-hosted server that signed in with the same account", LINKED, {}],
    ["a team's Cloud", TEAM, {}],
    ["a Cloud with no account signed in to this app", MY_CLOUD, { account: null, remembered: { accountId: "a1", origin: MY_CLOUD } }],
    ["a Cloud remembered for another account", STUDIO, { remembered: { accountId: "a2", origin: STUDIO } }],
  ]) {
    test(`${name} still needs the approval, and isn't asked: ${action}`, async () => {
      const { call, approvals, questions, started } = app(origin, known);
      assert.equal(await call(action), false);
      assert.deepEqual(approvals, [origin]);
      assert.deepEqual(questions, []);
      assert.deepEqual(started, []);
    });
  }
}

test("a frame inside My Cloud's page starts nothing", async () => {
  const { call, approvals, questions } = app(MY_CLOUD);
  assert.equal(await call("begin", { url: `${MY_CLOUD}/app` }), false);
  assert.deepEqual([approvals, questions], [[], []]);
});
