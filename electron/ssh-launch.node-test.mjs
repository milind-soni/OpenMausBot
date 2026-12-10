import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AUTO_RETURN_MS, connectingPage, createSshLaunch, launchFallbackFile } from "./ssh-launch.mjs";
import { watchServers } from "./server-install-main.mjs";

const t = (key, params = {}) => `${key}${Object.keys(params).length ? JSON.stringify(params) : ""}`;
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const garage = { id: "garage", kind: "remote", name: "Garage", origin: "http://127.0.0.1:47011", ssh: { target: "maus@garage", localPort: 47011, remotePort: 8799 } };

/** `answers`: what each message box resolves to, in order; past them a box stays open until its signal aborts. */
function harness({ up = false, tunnel = { state: "connecting" }, saved = null, answers = [], showing = () => true, switchWorks = true, duringSwitch = () => {} } = {}) {
  const state = { activeId: "garage", environments: [{ id: "local", kind: "local", name: "This computer" }, garage] };
  const loads = [], switches = [], boxes = [], timers = [];
  let stored = saved;
  let current = tunnel;
  let clock = 1_000_000;
  const replies = [...answers];
  const launch = createSshLaunch({
    tunnels: { ready: async () => up, view: () => ({ garage: current }) },
    entries: () => state.environments,
    activeId: () => state.activeId,
    showingLocal: () => showing(),
    parent: () => ({ window: true }),
    now: () => clock,
    timers: { setTimeout: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer; }, clearTimeout: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } },
    switchTo: async (id) => { switches.push(id); duringSwitch(id); if (!switchWorks && id === "local") return; state.activeId = id; launch.placeChanged(id); },
    dialog: { showMessageBox: (parent, options) => {
      const box = { ...options, parent, closed: false };
      boxes.push(box);
      const reply = replies.shift();
      if (reply) return Promise.resolve(reply);
      return new Promise((resolve) => options.signal?.addEventListener("abort", () => { box.closed = true; resolve({ response: options.cancelId ?? 0 }); }));
    } },
    t,
    store: { read: () => stored, write: (value) => { stored = value; } },
  });
  const win = { destroyed: false, url: "", isDestroyed() { return this.destroyed; }, webContents: { getURL: () => win.url }, loadURL: async (url) => { loads.push(url); win.url = url; } };
  const tunnelIs = (next) => { current = next; launch.tunnelsChanged({ garage: next }); };
  return { launch, state, loads, switches, boxes, win, timers, tunnelIs, stored: () => stored, later: (ms) => { clock += ms; } };
}

test("launching onto a server that answers: the window says it is connecting, then opens it", async () => {
  const h = harness({ up: true });
  await h.launch.open(h.win, garage);
  assert.equal(h.loads.length, 2);
  assert.match(decodeURIComponent(h.loads[0]), /<p>native\.sshLaunch\.connecting\{&quot;name&quot;:&quot;Garage&quot;\}<\/p>/);
  assert.equal(h.loads[1], garage.origin);
  assert.deepEqual(h.switches, []);
  assert.equal(h.stored(), null);
});

test("a server that doesn't answer in time: This computer for now, saying why, and back by itself once it answers", async () => {
  const h = harness();
  await h.launch.open(h.win, garage);
  await settle();
  assert.equal(h.loads.length, 1, "never the server's address that can't answer");
  assert.deepEqual(h.switches, ["local"]);
  assert.equal(h.boxes.length, 1);
  assert.deepEqual(h.boxes[0].parent, { window: true }, "parented, so it can be closed on macOS");
  assert.equal(h.boxes[0].message, 'native.dialog.unreachable.title{"name":"Garage"}');
  assert.match(h.boxes[0].detail, /native\.sshLaunch\.fellBack.*native\.sshLaunch\.reason\.slow/, "ssh still connecting at 15 s: it didn't answer in time");
  assert.deepEqual(h.boxes[0].buttons, ["native.common.ok", "native.sshLaunch.stay"]);
  assert.deepEqual(h.stored(), { id: "garage", chose: false, at: 1_000_000 });
  h.tunnelIs({ state: "noServer" });
  await settle();
  assert.deepEqual(h.switches, ["local"]);
  h.later(AUTO_RETURN_MS - 1);
  h.tunnelIs({ state: "up" });
  await settle();
  assert.deepEqual(h.switches, ["local", "garage"]);
  assert.equal(h.boxes.length, 1, "no question: the person never chose This computer");
  assert.equal(h.boxes[0].closed, true, "the box saying why closes with it");
  assert.equal(h.stored(), null);
});

test("the switch to This computer not happening leaves no wait behind, and the window says what to do instead of spinning", async () => {
  const h = harness({ switchWorks: false });
  await h.launch.open(h.win, garage);
  await settle();
  assert.deepEqual(h.switches, ["local"]);
  assert.equal(h.boxes.length, 0, "never says the person is on This computer");
  assert.equal(h.loads.length, 2);
  assert.match(decodeURIComponent(h.loads[1]), /native\.dialog\.unreachable\.title.*native\.sshLaunch\.reason\.slow.*native\.sshLaunch\.pickPlace/s);
  assert.equal(h.stored(), null);
  h.tunnelIs({ state: "up" });
  await settle();
  assert.deepEqual(h.switches, ["local"]);
  assert.equal(h.loads.at(-1), garage.origin, "the server answering again opens it: main's switch can't, it already has that place");
  assert.equal(h.loads.length, 3);
  h.tunnelIs({ state: "down" });
  h.tunnelIs({ state: "up" });
  await settle();
  assert.equal(h.loads.length, 3, "once");

  const elsewhere = harness({ switchWorks: false });
  await elsewhere.launch.open(elsewhere.win, garage);
  await settle();
  elsewhere.state.activeId = "mini";
  elsewhere.tunnelIs({ state: "up" });
  await settle();
  assert.equal(elsewhere.loads.length, 2, "not over a place the person went to meanwhile");
});

test("a tunnel that comes up while the app is still switching to This computer goes straight back", async () => {
  let racing;
  racing = harness({ duringSwitch: (id) => { if (id === "local") racing.tunnelIs({ state: "up" }); } });
  await racing.launch.open(racing.win, garage);
  await settle();
  assert.deepEqual(racing.switches, ["local", "garage"], "seen as soon as the fallback is recorded");
  assert.equal(racing.stored(), null);
});

test("past ten minutes, or after a quit, the server coming back asks once instead of switching", async () => {
  const late = harness({ answers: [Promise.resolve({ response: 0 }), Promise.resolve({ response: 1 })] });
  await late.launch.open(late.win, garage);
  await settle();
  late.later(AUTO_RETURN_MS);
  late.tunnelIs({ state: "up" });
  await settle();
  assert.equal(late.boxes[1].message, 'native.sshLaunch.back{"name":"Garage"}');
  assert.deepEqual(late.boxes[1].buttons, ["native.sshLaunch.switchBack", "native.sshLaunch.notNow"]);
  assert.deepEqual(late.switches, ["local"], "Not now");
  assert.equal(late.stored(), null);

  const relaunched = harness({ saved: { id: "garage", chose: false, at: 1_000_000 }, answers: [Promise.resolve({ response: 0 })] });
  relaunched.state.activeId = "local";
  relaunched.tunnelIs({ state: "up" });
  await settle();
  assert.equal(relaunched.boxes.length, 1, "asked, even within ten minutes: this is another run");
  assert.deepEqual(relaunched.switches, ["garage"], "Switch to it");
});

test("after Stay on This computer, the server answering again asks once, and Switch to it goes back", async () => {
  const h = harness({ tunnel: { state: "down" }, answers: [Promise.resolve({ response: 1 }), Promise.resolve({ response: 0 })] });
  await h.launch.open(h.win, garage);
  await settle();
  assert.match(h.boxes[0].detail, /reason\.down/);
  assert.equal(h.stored().chose, true);
  h.tunnelIs({ state: "up" });
  await settle();
  assert.equal(h.boxes.length, 2);
  assert.deepEqual(h.switches, ["local", "garage"]);
  assert.equal(h.stored(), null);
  const noServer = harness({ tunnel: { state: "noServer" }, answers: [Promise.resolve({ response: 0 })] });
  await noServer.launch.open(noServer.win, garage);
  assert.match(noServer.boxes[0].detail, /reason\.noServer/);
});

test("the is-back question closes when the person goes elsewhere, and Switch to it checks the server is still there", async () => {
  const elsewhere = harness({ saved: { id: "garage", chose: true, at: 0 } });
  elsewhere.state.activeId = "local";
  elsewhere.tunnelIs({ state: "up" });
  await settle();
  assert.equal(elsewhere.boxes.length, 1);
  elsewhere.state.activeId = "mini";
  elsewhere.launch.placeChanged("mini");
  await settle();
  assert.equal(elsewhere.boxes[0].closed, true);
  assert.deepEqual(elsewhere.switches, []);
  assert.equal(elsewhere.stored(), null);

  let answer;
  const dropped = harness({ saved: { id: "garage", chose: true, at: 0 }, answers: [new Promise((resolve) => { answer = resolve; })] });
  dropped.state.activeId = "local";
  dropped.tunnelIs({ state: "up" });
  await settle();
  dropped.tunnelIs({ state: "down", problem: "unreachable" });
  answer({ response: 0 });
  await settle();
  assert.deepEqual(dropped.switches, [], "not onto a server that just went again");
  assert.equal(dropped.boxes[1].message, 'native.sshLaunch.dropped{"name":"Garage"}');
  assert.deepEqual(dropped.stored(), { id: "garage", chose: true, at: 0 }, "it asks again when the server is back");
  assert.equal(dropped.boxes.length, 2);
  dropped.tunnelIs({ state: "up" });
  dropped.tunnelIs({ state: "down", problem: "unreachable" });
  dropped.tunnelIs({ state: "up" });
  await settle();
  assert.equal(dropped.boxes.length, 2, "a flapping tunnel never stacks another box on the open one");
  dropped.state.activeId = "mini";
  dropped.launch.placeChanged("mini");
  await settle();
  assert.equal(dropped.boxes[1].closed, true, "and it closes when the person goes elsewhere");
});

test("going to another place meanwhile ends the wait; My Cloud's screens are never left for the server", async () => {
  const elsewhere = harness({ saved: { id: "garage", chose: false, at: 0 } });
  elsewhere.state.activeId = "local";
  elsewhere.launch.placeChanged("mini");
  elsewhere.state.activeId = "mini";
  elsewhere.tunnelIs({ state: "up" });
  await settle();
  assert.deepEqual(elsewhere.switches, []);
  assert.equal(elsewhere.stored(), null);

  let showing = false;
  const onCloud = harness({ showing: () => showing });
  await onCloud.launch.open(onCloud.win, garage);
  await settle();
  onCloud.tunnelIs({ state: "up" });
  await settle();
  assert.deepEqual(onCloud.switches, ["local"], "the window shows My Cloud (or its waking screen): it isn't pulled off it");
  assert.equal(onCloud.timers.length, 1);
  showing = true;
  onCloud.timers.shift().run();
  await settle();
  assert.deepEqual(onCloud.switches, ["local", "garage"]);
});

test("a window closed meanwhile is left alone", async () => {
  const closed = harness();
  closed.win.destroyed = true;
  await closed.launch.open(closed.win, garage);
  assert.deepEqual(closed.switches, []);
  assert.equal(closed.boxes.length, 0);
});

test("the fallback is kept in a file, and a broken file reads as none", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-ssh-launch-"));
  try {
    const store = launchFallbackFile(join(dir, "ssh-servers", "launch-fallback.json"));
    assert.equal(store.read(), null);
    store.write({ id: "garage", chose: true, at: 5 });
    assert.deepEqual(store.read(), { id: "garage", chose: true, at: 5 });
    store.write(null);
    assert.equal(store.read(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the connecting page escapes the server's name", () => {
  const page = decodeURIComponent(connectingPage("<b>x</b>", (key, { name }) => `Connecting to ${name}…`));
  assert.ok(page.includes("Connecting to &lt;b&gt;x&lt;/b&gt;…"));
  assert.ok(!page.includes("<b>x</b>"));
});

test("a tunnel coming up and a setup finishing each ask for that server's check once", () => {
  const opened = [], finished = [];
  const watch = watchServers({ opened: (id) => opened.push(id), finished: (id) => finished.push(id) });
  watch.tunnels({ garage: { state: "connecting" } });
  watch.tunnels({ garage: { state: "up" }, mini: { state: "down" } });
  watch.tunnels({ garage: { state: "up" }, mini: { state: "up" } });
  watch.tunnels({ garage: { state: "down" }, mini: { state: "up" } });
  watch.tunnels({ garage: { state: "up" }, mini: { state: "up" } });
  assert.deepEqual(opened, ["garage", "mini", "garage"]);
  watch.install({ status: "running" });
  watch.install({ status: "done", result: { id: "garage" } });
  watch.install({ status: "done", result: { id: "garage" } });
  watch.install({ status: "idle" });
  watch.install({ status: "running" });
  watch.install({ status: "failed" });
  watch.install({ status: "running" });
  watch.install({ status: "done", result: { id: "garage" } });
  assert.deepEqual(finished, ["garage", "garage"], "an install and an update after it, each once");
});
