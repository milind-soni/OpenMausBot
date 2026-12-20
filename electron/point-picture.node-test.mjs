import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pointerDevArgs, takePicture } from "./point-main.mjs";

test("development switches never reach a packaged app, and a picture is only taken from its own folder", () => {
  assert.deepEqual(pointerDevArgs({ OMB_POINT_SIMULATED: "1" }, true), []);
  assert.deepEqual(pointerDevArgs({ OMB_POINT_SIMULATED: "1" }, false), ["--dev-simulated"]);
  assert.deepEqual(pointerDevArgs({}, false), []);
  const dir = mkdtempSync(path.join(os.tmpdir(), "omb-point-test-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "omb-point-other-"));
  writeFileSync(path.join(dir, "screen-1-5.jpg"), "jpeg");
  writeFileSync(path.join(other, "screen-1-5.jpg"), "jpeg");
  writeFileSync(path.join(dir, "notes.txt"), "secret");
  mkdirSync(path.join(dir, "sub"));
  writeFileSync(path.join(dir, "sub", "screen-1-5.jpg"), "jpeg");
  assert.equal(takePicture(path.join(other, "screen-1-5.jpg"), dir), null);
  assert.equal(takePicture(path.join(dir, "notes.txt"), dir), null);
  assert.equal(takePicture(path.join(dir, "sub", "screen-1-5.jpg"), dir), null);
  assert.equal(takePicture(path.join(dir, "..", path.basename(other), "screen-1-5.jpg"), dir), null);
  assert.equal(String(takePicture(path.join(dir, "screen-1-5.jpg"), dir)), "jpeg");
  assert.equal(existsSync(path.join(dir, "screen-1-5.jpg")), false, "read once, then gone");
});
