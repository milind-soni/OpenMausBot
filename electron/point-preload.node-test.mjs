import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

function input(paired = true, signedIn = false) {
  const ipcRenderer = new EventEmitter();
  let bridge;
  const contextBridge = { exposeInMainWorld(_name, api) { bridge = api; } };
  runInNewContext(readFileSync(new URL("./point-preload.cjs", import.meta.url), "utf8"), {
    require: () => ({ contextBridge, ipcRenderer }), process: { argv: paired ? ["--paired-point", ...(signedIn ? ["--signed-in-point"] : []), "--point-scope=" + "a".repeat(64)] : [] },
  });
  const emit = (kind, value) => ipcRenderer.emit("point-card:" + kind, {}, value);
  return { bridge, emit, ipcRenderer };
}

test("a paired input drops buffered capture data on reset but keeps permission and download updates", () => {
  const { bridge, emit } = input();
  assert.equal(bridge.paired.scope, "a".repeat(64));
  emit("access", { screenRecording: true });
  emit("voice-ready", { percent: 40, megabytes: 147 });
  emit("voice-error", { reason: "failed" });
  for (const kind of ["capture", "picture", "words", "recording"]) emit(kind, { id: 1 });
  emit("reset");
  emit("capture", { id: 2 });
  const seen = [];
  const stop = bridge.listen(({ kind, value }) => seen.push([kind, value]));
  stop();
  assert.deepEqual(seen, [
    ["access", { screenRecording: true }],
    ["voice-ready", { percent: 40, megabytes: 147 }],
    ["reset", undefined],
    ["capture", { id: 2 }],
  ]);
});

test("reset reaches active listeners and a later subscription receives only new input", () => {
  const { bridge, emit } = input();
  const first = [];
  const second = [];
  const stopFirst = bridge.listen(({ kind }) => first.push(kind));
  const stopSecond = bridge.listen(({ kind }) => second.push(kind));
  emit("capture", { id: 1 });
  stopFirst();
  emit("reset");
  stopSecond();
  assert.deepEqual(first, ["capture"]);
  assert.deepEqual(second, ["capture", "reset"]);

  emit("picture", { id: 2 });
  emit("reset");
  emit("reset");
  emit("words", { id: 3 });
  const third = [];
  const stopThird = bridge.listen(({ kind }) => third.push(kind));
  stopThird();
  assert.deepEqual(third, ["reset", "words"]);
});

test("reset preserves a screen permission refusal without replaying pictures", () => {
  const { bridge, emit } = input();
  const denied = { id: 1, error: "no-access", asked: true };
  emit("picture", denied);
  emit("picture", { id: 2, bytes: new Uint8Array([42]) });
  emit("picture", { id: 3, error: "failed" });
  emit("reset");
  const seen = [];
  const stop = bridge.listen(({ kind, value }) => seen.push([kind, value]));
  stop();
  assert.deepEqual(seen, [["picture", denied], ["reset", undefined]]);
});

test("the next capture receives the reissued alert and current permission after a reset", () => {
  const { bridge, emit } = input();
  emit("capture", { id: 1 });
  emit("picture", { id: 1, error: "no-access", asked: true });
  emit("voice-ready", { percent: 40 });
  emit("voice-error", { reason: "failed" });
  emit("reset");
  emit("access", { screenRecording: true, asked: true });
  emit("voice-ready", { percent: null });
  emit("capture", { id: 2 });
  emit("voice-error", { reason: "failed" });
  emit("picture", { id: 2, bytes: new Uint8Array([2]) });
  emit("words", { id: 2, text: "new input" });
  const seen = [];
  const stop = bridge.listen(({ kind, value }) => seen.push([kind, value]));
  stop();
  assert.deepEqual(seen, [
    ["picture", { id: 1, error: "no-access", asked: true }],
    ["voice-ready", { percent: 40 }],
    ["reset", undefined],
    ["access", { screenRecording: true, asked: true }],
    ["voice-ready", { percent: null }],
    ["capture", { id: 2 }],
    ["voice-error", { reason: "failed" }],
    ["picture", { id: 2, bytes: new Uint8Array([2]) }],
    ["words", { id: 2, text: "new input" }],
  ]);
});

test("an unpaired panel still delivers its complete event history in order", () => {
  const { bridge, emit } = input(false);
  assert.equal(bridge.paired, undefined);
  const events = ["capture", "picture", "reset", "recording"];
  for (const kind of events) emit(kind);
  const seen = [];
  const stop = bridge.listen(({ kind }) => seen.push(kind));
  stop();
  assert.deepEqual(seen, events);
});

test("only signed-in inputs expose recipient lookup and thread creation", () => {
  assert.equal(input(false).bridge.paired, undefined);
  assert.equal(input().bridge.paired.list, undefined);
  assert.equal(input().bridge.paired.create, undefined);
  const { bridge, ipcRenderer } = input(true, true);
  ipcRenderer.invoke = (...args) => args;
  assert.equal(input().bridge.paired.replies, undefined);
  assert.deepEqual(bridge.paired.replies("ignored"), ["point-card:replies"]);
  assert.deepEqual(bridge.paired.list(), ["point-card:list"]);
  assert.deepEqual(bridge.paired.create("one", "id"), ["point-card:create", "one", "id"]);
});
