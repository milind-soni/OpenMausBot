import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MAX_BYTES, MAX_WORKSPACES, WARM_MS, warmWorkspaces } from "./warm-workspaces.mjs";
import { WARM_MAX_BYTES } from "../shared/warm-snapshot.ts";

const hash = value => createHash("sha256").update(value).digest("hex");
const key = hash("authorized");
function fixture() {
  let clock = 0, low = false, handle;
  const cache = warmWorkspaces({ now: () => clock, pressure: () => low });
  cache.install({ handle(name, fn) { assert.equal(name, "workspaces:warm"); handle = fn; } }, event => event.allowed);
  const at = (origin, allowed = true) => (action, ...args) => handle({ senderFrame: { url: origin }, allowed }, action, ...args);
  return { cache, at, pass: ms => { clock += ms; }, pressure: () => { low = true; } };
}

test("a validator cannot read data, nor can a different origin, port, subframe or unconfirmed digest", () => {
  const { at, cache } = fixture();
  const url = "https://team.example", own = at(url), text = '"bots":["private"]}';
  own("save", key, text);
  assert.equal(own("validator"), hash(key));
  assert.equal(own("read", hash(key), hash(text)), null);
  assert.equal(own("read", key, hash("other")), null);
  assert.equal(at(url, false)("read", key, hash(text)), null);
  for (const other of ["https://else.example", url + ":1234", "http://team.example", "data:text/html,hi"]) {
    assert.equal(at(other)("read", key, hash(text)), null);
  }
  assert.equal(at(url + "/chat")("read", key, hash(text)), text);
  own("drop");
  assert.equal(cache.recent(url), false);
});

test("bounded by UTF-8 bytes and LRU, expires in the background and clears on pressure or account change", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { at, cache, pass, pressure } = fixture();
  const origins = ["http://127.0.0.1:8444", "https://cloud.example", "https://team.example", "https://four.example"];
  const [local, cloud, team, fourth] = origins.map(url => at(url));
  assert.equal(MAX_BYTES, WARM_MAX_BYTES);
  assert.equal(MAX_WORKSPACES, 3);
  local("save", key, "😀".repeat(MAX_BYTES / 4 + 1));
  assert.equal(local("validator"), null);
  cache.accountChanged("A");
  for (const save of [local, cloud, team]) save("save", key, "x".repeat(MAX_BYTES));
  assert.equal(local("read", key, hash("x".repeat(MAX_BYTES))).length, MAX_BYTES);
  fourth("save", key, "4");
  assert.deepEqual(origins.map(cache.recent), [true, false, true, true]);
  cache.accountChanged("A");
  assert.equal(cache.recent(origins[0]), true);
  cache.accountChanged("B");
  assert.equal(origins.some(cache.recent), false);
  local("save", key, "abc");
  t.mock.timers.tick(WARM_MS);
  assert.equal(local("validator"), null);
  cloud("save", key, "abc");
  pass(WARM_MS);
  assert.equal(cloud("validator"), null);
  team("save", key, "abc");
  pressure();
  assert.equal(team("validator"), null);
  local("save", key, "abc");
  assert.equal(origins.some(cache.recent), false);
});
