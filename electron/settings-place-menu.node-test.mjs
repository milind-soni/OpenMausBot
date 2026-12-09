import assert from "node:assert/strict";
import test from "node:test";
import { installSettingsPlaceMenu, settingsPlaces } from "./settings-place-menu.mjs";

const rows = [
  { id: "local", name: "This computer", opens: true, active: true },
  { id: "croissant", name: "croissant.home.arpa", opens: true },
  { id: "cloud", name: "My Cloud", opens: true },
  { id: "profile:work", name: "Work", opens: true, profile: "work" },
  { id: "signed-in:x", name: "Their server", opens: false },
  { id: "pending:c", name: "New Cloud", opens: true, cloudId: "c" },
  { id: "account:b", name: "Other account", opens: true, account: "b" },
];

function harness({ places = rows, shows = () => true, pick = null, allowed = true } = {}) {
  const handlers = new Map(), calls = [];
  installSettingsPlaceMenu({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    guard: (handler) => (event, ...args) => { if (!allowed) throw new Error("only the window's own page"); return handler(event, ...args); },
    places: () => places,
    popup: async (items, choose) => { calls.push(["menu", items]); if (pick) choose(pick); },
    open: async (id) => { calls.push(["open", id]); },
    shows, send: (page) => calls.push(["settings", page]),
  });
  return { calls, call: (channel, ...args) => handlers.get(channel)({}, ...args) };
}

test("lists this computer and the places that open here, never a workspace, another account's place or one still being made", () => {
  assert.deepEqual(settingsPlaces(rows).map((place) => place.id), ["local", "croissant", "cloud"]);
});

test("a page learns only how many places there are, and only the window's own page may ask", async () => {
  assert.equal(await harness().call("settings:places"), 3);
  await assert.rejects(async () => harness({ allowed: false }).call("settings:places"), /own page/);
  await assert.rejects(async () => harness({ allowed: false }).call("settings:place-menu", "ai"), /own page/);
});

test("the place chosen in the menu opens, and Settings opens there on the same page", async () => {
  const f = harness({ pick: "croissant" });
  await f.call("settings:place-menu", "ai");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.calls[0], ["menu", [{ id: "local", label: "This computer", checked: true }, { id: "croissant", label: "croissant.home.arpa", checked: false }, { id: "cloud", label: "My Cloud", checked: false }]]);
  assert.deepEqual(f.calls.slice(1), [["open", "croissant"], ["settings", "ai"]]);
});

test("nothing opens for the place already shown, a page name it doesn't know, a switch another click replaced, or one place alone", async () => {
  const same = harness({ pick: "local" });
  await same.call("settings:place-menu", "ai");
  assert.deepEqual(same.calls.map(([kind]) => kind), ["menu"]);
  const odd = harness({ pick: "cloud" });
  await odd.call("settings:place-menu", "../x");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(odd.calls.slice(1), [["open", "cloud"]]);
  const replaced = harness({ pick: "cloud", shows: () => false });
  await replaced.call("settings:place-menu", "ai");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replaced.calls.slice(1), [["open", "cloud"]]);
  const alone = harness({ places: [rows[0]] });
  await alone.call("settings:place-menu", "ai");
  assert.deepEqual(alone.calls, []);
});
