import assert from "node:assert/strict";
import test from "node:test";

import { HOME_SCREEN_PATH, installHomeWindowIpc, OPEN_MS } from "./home-window.mjs";
import { LOCAL, world } from "./fixtures/home-window-world.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the recovery owns the window until it settles, and a server chosen meanwhile takes it back", async () => {
  const garage = "https://garage.example.test";
  const marker = { frozen: true, cloud: garage, place: "Garage server" };
  const choosing = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}` });
  choosing.reopenAnswer = false;
  let chosen = () => {};
  choosing.reopenGate = new Promise((resolve) => { chosen = resolve; });
  const recoveringChoice = choosing.home.show();
  for (let i = 0; i < 200 && choosing.reopened.length === 0; i++) await tick();
  choosing.home.cancel();
  chosen();
  await recoveringChoice;
  assert.deepEqual(choosing.local, [], "no frozen page either way");
  assert.notEqual(choosing.home.view().screen, "offline", "a server chosen while the recovery runs keeps the screen to itself");
  const leaving = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}` });
  leaving.reopenAnswer = false;
  await leaving.home.show();
  assert.deepEqual(leaving.home.view(), { screen: "offline", name: "Garage server", reason: "Your bots are on Garage server." });
  assert.equal(leaving.timers.length, 1, "it was going to look again by itself");
  leaving.url = "https://studio.example.test/";
  leaving.home.cancel();
  assert.equal(leaving.timers.length, 0, "the recovery's own retry is retired with it");
  await leaving.later(5_000);
  assert.equal(leaving.url, "https://studio.example.test/", "the retry left with the recovery it belonged to");
  const overlapped = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}` });
  overlapped.reopenGate = new Promise(() => {});
  let settled = false;
  const firstLook = overlapped.home.show().then(() => { settled = true; });
  for (let i = 0; i < 200 && overlapped.timers.length === 0; i++) await tick();
  overlapped.url = `${garage}/`;
  await overlapped.home.show();
  await overlapped.later(OPEN_MS);
  await tick();
  assert.equal(settled, true, "a second show() leaves the deadline to the recovery");
  assert.deepEqual(overlapped.home.view(), { screen: "offline", name: "Garage server", reason: "Your bots are on Garage server." }, "a page that never commits is still bounded");
  assert.equal(overlapped.timers.length, 1, "and looks again by itself");
  await firstLook;
  const replaced = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}` });
  let releaseOld = () => {};
  replaced.reopenAnswer = false;
  replaced.reopenGate = new Promise((resolve) => { releaseOld = resolve; });
  const old = replaced.home.show();
  for (let i = 0; i < 200 && replaced.reopened.length === 0; i++) await tick();
  replaced.home.cancel();
  replaced.reopenGate = new Promise(() => {});
  const newer = replaced.home.show();
  for (let i = 0; i < 200 && replaced.reopened.length === 1; i++) await tick();
  releaseOld();
  await old;
  void replaced.home.show();
  await tick();
  await tick();
  assert.equal(replaced.reopened.length, 2, "a cancelled recovery never unlocks the one that replaced it");
  void newer;
});


test("a frozen copy's server that doesn't answer offers Use this computer instead, which opens this computer's own copy", async () => {
  const garage = "https://garage.example.test";
  const marker = { frozen: true, cloud: garage, place: "Garage server" };
  let answer = true;
  const asked = [];
  const w = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}`,
    deps: { useHere: async () => { asked.push("useHere"); if (answer) w.marker = null; return answer; } } });
  w.reopenAnswer = false;
  assert.equal(await w.home.useHere(), false, "nothing to offer before the screen says the server doesn't answer");
  assert.deepEqual(asked, []);
  await w.home.show();
  assert.deepEqual(w.home.view(), { screen: "offline", name: "Garage server", reason: "Your bots are on Garage server.", here: true });
  answer = false;
  assert.equal(await w.home.useHere(), false, "the copy couldn't open: the screen stays");
  assert.equal(w.home.view().screen, "offline");
  answer = true;
  assert.equal(await w.home.useHere(), true);
  assert.deepEqual(w.local, [true], "this computer's own page is shown, leaving the screen");
  assert.equal(w.url, `${LOCAL}/`);
  assert.equal(w.home.view().screen, "opening", "the offline screen is gone");
  assert.deepEqual(w.timers, [], "and nothing looks for the server again");
  assert.equal(w.reopened.length, 1, "the server isn't asked for again");
  const handlers = new Map();
  installHomeWindowIpc({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} }, homeWindow: w.home, cloudPage: () => null });
  w.url = `${garage}/`;
  assert.throws(() => handlers.get("home:use-here")({ sender: w.contents, senderFrame: w.contents.mainFrame }), /only available/, "only this computer's screen asks");
  // An older app's own-home code without the way back: the screen offers only Try again.
  const older = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}` });
  older.reopenAnswer = false;
  await older.home.show();
  assert.equal(older.home.view().here, undefined);
  assert.equal(await older.home.useHere(), false);
});

test("a look again that starts while Use this computer instead waits never puts the offline screen back over this computer's page", async () => {
  const marker = { frozen: true, cloud: "https://garage.example.test", place: "Garage server" };
  let finishHere = () => {};
  const w = world({ journal: null, marker, state: { status: "signed-out" }, url: `${LOCAL}${HOME_SCREEN_PATH}`,
    deps: { useHere: () => new Promise((resolve) => { finishHere = resolve; }) } });
  w.reopenAnswer = false;
  await w.home.show();
  assert.equal(w.home.view().here, true);
  const choosing = w.home.useHere();
  let releaseLook = () => {};
  w.reopenGate = new Promise((resolve) => { releaseLook = resolve; });
  await w.later(3_600_000);
  for (let i = 0; i < 200 && w.reopened.length === 1; i++) await tick();
  assert.equal(w.reopened.length, 2, "the timer's look again is under way");
  w.marker = null;
  finishHere(true);
  assert.equal(await choosing, true);
  releaseLook();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(w.url, `${LOCAL}/`, "this computer's own page stays");
  assert.notEqual(w.home.view().screen, "offline");
});
