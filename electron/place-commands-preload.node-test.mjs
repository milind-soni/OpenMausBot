// The page's bridge for Settings' switches that let one place run commands on another (preload.cjs): turning one on
// reaches main only from this computer's own page, and only from the person's own click.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
const origin = "http://127.0.0.1:48992";
function load({ remote = false, active }) {
  const invoked = [];
  let bridge;
  const context = vm.createContext({
    process: { platform: "fixture", argv: [`--omb-local-origin=${origin}`, "--omb-company-desktop=1"] },
    location: { origin: remote ? "https://omb-u-aaaaaaaaaaaa.fly.dev" : origin }, TextEncoder,
    navigator: { userActivation: { isActive: active } },
    localStorage: { getItem: () => null },
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } }, ipcRenderer: {
      on: () => {}, removeListener: () => {}, send: () => {}, sendSync: () => false,
      invoke: (...args) => { invoked.push(args); return Promise.resolve([]); },
    } }),
  });
  vm.runInContext(source, context);
  return { bridge, invoked };
}

test("turning a place's commands on needs the person's own click; turning one off or reading them does not", async () => {
  const idle = load({ active: false });
  for (const [from, to] of [["cloud", "computer"], ["cloud", "s0a1b2c3d"], ["s0a1b2c3d", "cloud"]]) {
    await assert.rejects(idle.bridge.placesTogether.setCommandsBetween(from, to, true), /Settings on this computer's page/);
  }
  assert.deepEqual(idle.invoked, []);
  await idle.bridge.placesTogether.setCommandsBetween("cloud", "computer", false);
  await idle.bridge.placesTogether.commandsBetween();
  assert.deepEqual(idle.invoked, [["places-together:set-commands-between", "cloud", "computer", false], ["places-together:commands-between"]]);

  const clicked = load({ active: true });
  await clicked.bridge.placesTogether.setCommandsBetween("cloud", "computer", true);
  assert.deepEqual(clicked.invoked, [["places-together:set-commands-between", "cloud", "computer", true]]);
});

test("My Cloud's own page never reaches them, click or not", async () => {
  const remote = load({ remote: true, active: true });
  await assert.rejects(remote.bridge.placesTogether.setCommandsBetween("cloud", "computer", true), /Settings on this computer's page/);
  assert.equal((await remote.bridge.placesTogether.commandsBetween()).length, 0);
  assert.deepEqual(remote.invoked.filter(([channel]) => channel.includes("commands-between")), []);
});
