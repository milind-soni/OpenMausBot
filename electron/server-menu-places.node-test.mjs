import assert from "node:assert/strict";
import test from "node:test";

import { createServerMenuPlaces } from "./server-menu-places.mjs";

function harness({ places, folders = [], said = { outcome: "switched" } }) {
  const calls = [];
  let list = places;
  const menu = createServerMenuPlaces({
    places: () => list,
    folder: id => folders.includes(id),
    openListed: async id => { calls.push(["open", id]); if (said instanceof Error) throw said; return typeof said === "function" ? said(id) : said; },
    openFolder: id => calls.push(["folder", id]),
    openSheet: request => calls.push(["sheet", request]),
    rebuild: () => calls.push(["rebuild"]),
  });
  return { menu, calls, set: next => { list = next; } };
}

const PLACES = [
  { id: "local", name: "This computer", kind: "computer", opens: true, active: true },
  { id: "pending:c1", name: "New", kind: "cloud", opens: true, progress: 0.1 },
  { id: "theirs", name: "Their Cloud", kind: "cloud", opens: true, account: "acct-2", group: "acct-2", email: "b@example.test" },
];

test("the menu is built again only when a row it shows changes, never for a Cloud's setup progress or a switch under way", () => {
  const f = harness({ places: PLACES });
  f.menu.list();
  f.menu.changed(PLACES.map(place => (place.progress === undefined ? place : { ...place, progress: 0.5 })));
  f.menu.changed(PLACES.map(place => (place.id === "local" ? { ...place, settling: "Ada" } : place)));
  assert.deepEqual(f.calls, [], "nothing the Server list shows changed");
  const moved = PLACES.map(place => ({ ...place, active: place.id === "theirs" || undefined }));
  f.menu.changed(moved);
  assert.deepEqual(f.calls, [["rebuild"]], "another place is on screen");
  f.set(moved); f.menu.list();
  f.menu.changed(moved.slice(0, 2));
  assert.equal(f.calls.length, 2, "a place left the list");
});

test("a menu never built, or a list that couldn't be read, is built (again) on the next change", () => {
  const f = harness({ places: PLACES });
  f.menu.changed(PLACES);
  assert.deepEqual(f.calls, [["rebuild"]]);
  const broken = harness({ places: PLACES });
  broken.set(null);
  assert.equal(broken.menu.list(), null);
  broken.set(PLACES);
  broken.menu.changed(PLACES);
  assert.deepEqual(broken.calls, [["rebuild"]]);
});

test("another account's place that needs its sign-in opens the accounts sheet on that sign-in, as its tab's click does", async () => {
  const f = harness({ places: PLACES, said: { outcome: "sign-in" } });
  await f.menu.open("theirs");
  assert.deepEqual(f.calls, [["open", "theirs"], ["sheet", { adding: "b@example.test" }], ["rebuild"]], "the place's account when the switch names none");
  const named = harness({ places: PLACES, said: { outcome: "sign-in", email: "c@example.test" } });
  await named.menu.open("theirs");
  assert.deepEqual(named.calls.at(-2), ["sheet", { adding: "c@example.test" }]);
});

test("a switch that didn't go through says why on the sheet; one that did opens nothing", async () => {
  for (const outcome of ["moving", "gone", "failed"]) {
    const f = harness({ places: PLACES, said: { outcome } });
    await f.menu.open("theirs");
    assert.deepEqual(f.calls.slice(-2), [["sheet", { outcome }], ["rebuild"]]);
  }
  const ok = harness({ places: PLACES });
  await ok.menu.open("pending:c1");
  const quiet = harness({ places: PLACES, said: undefined });
  await quiet.menu.open("local");
  assert.deepEqual([...ok.calls, ...quiet.calls], [["open", "pending:c1"], ["rebuild"], ["open", "local"], ["rebuild"]]);
});

test("a workspace saved by its folder opens as the account menu opens it, not through the tabs' list, which doesn't have it", async () => {
  const f = harness({ places: PLACES, folders: ["second"] });
  await f.menu.open("second");
  assert.deepEqual(f.calls, [["folder", "second"], ["rebuild"]]);
});

test("the menu checks a row the moment it is chosen: once the switch is over, however it ended, it is built again so its check is the place on screen", async () => {
  // The person cancels the "isn't answering" dialog: the switch ends with nothing said, and the window stays where it was.
  const cancelled = harness({ places: PLACES, said: undefined });
  await cancelled.menu.open("theirs");
  assert.deepEqual(cancelled.calls, [["open", "theirs"], ["rebuild"]]);
  // A switch that throws (the place went meanwhile): the error is the caller's to show, and the menu is put right first.
  const failed = harness({ places: PLACES, said: new Error("no longer here") });
  await assert.rejects(failed.menu.open("theirs"), /no longer here/);
  assert.deepEqual(failed.calls, [["open", "theirs"], ["rebuild"]]);
});
