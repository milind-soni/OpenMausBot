import { readFileSync } from "node:fs";
import vm from "node:vm";
import { LOCAL } from "./home-window-world.mjs";

const PRELOAD = readFileSync(new URL("../preload.cjs", import.meta.url), "utf8");
export function preload(origin, { point = false, picker = false, home = false, ownHome = false, activation = false, pairedElsewhere = false } = {}) {
  let bridge; const invoked = [], synced = [], listeners = new Map();
  vm.runInNewContext(PRELOAD, {
    process: { platform: "darwin", argv: [`--omb-local-origin=${LOCAL}`, ...(pairedElsewhere ? ["--openmausbot-remote-client"] : ["--omb-company-desktop=1"])] },
    location: { origin }, navigator: { userActivation: { isActive: activation } }, TextEncoder, localStorage: { getItem: () => null },
    queueMicrotask,
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on: (channel, listener) => listeners.set(channel, listener), removeListener() {}, send() {}, sendSync: (channel) => { synced.push(channel); return channel === "point-and-ask:picker" ? picker : channel === "point-and-ask:cloud" ? point : channel === "home:page" ? home : channel === "own-home:page" ? ownHome : null; },
        invoke: (...args) => { invoked.push(args); return Promise.resolve(); } } }),
  });
  const tell = (channel, ...args) => listeners.get(channel)?.({}, ...args);
  return { bridge, invoked, synced, tell };
}
