import assert from "node:assert/strict";
import test from "node:test";
import { actingBots, jobLanes } from "./lent-jobs.mjs";

const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { opened, open }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test("two changes to files never overlap, while a read and a command run beside them", async () => {
  const inLane = jobLanes(), first = gate(), log = [];
  const signal = new AbortController().signal;
  const a = inLane({ action: "append_file", path: "a.md" }, signal, async () => { log.push("a start"); await first.opened; log.push("a end"); });
  const b = inLane({ action: "append_file", path: "A.md" }, signal, async () => { log.push("b"); });
  const read = inLane({ action: "read_file", path: "a.md" }, signal, async () => { log.push("read"); });
  const command = inLane({ action: "run_command", command: "ls" }, signal, async () => { log.push("command"); });
  await read; await command; await tick();
  assert.deepEqual(log.toSorted(), ["a start", "command", "read"]);
  first.open(); await a; await b;
  assert.deepEqual(log.slice(3), ["a end", "b"]);
});

test("calls to one tool server wait for each other; calls to another server do not", async () => {
  const inLane = jobLanes(), first = gate(), log = [];
  const signal = new AbortController().signal;
  const one = inLane({ action: "mcp_call", server: { name: "notes" } }, signal, async () => { log.push("notes 1"); await first.opened; });
  const two = inLane({ action: "mcp_tools", server: { name: "notes" } }, signal, async () => { log.push("notes 2"); });
  const other = inLane({ action: "mcp_call", server: { name: "files" } }, signal, async () => { log.push("files"); });
  await other; await tick();
  assert.deepEqual(log.toSorted(), ["files", "notes 1"]);
  first.open(); await one; await two;
  assert.deepEqual(log.slice(2), ["notes 2"]);
});

test("a job stopped while it waits never runs, and the next one still waits for the running one", async () => {
  const inLane = jobLanes(), first = gate(), log = [], stop = new AbortController();
  const signal = new AbortController().signal;
  const one = inLane({ action: "write_file" }, signal, async () => { log.push("one"); await first.opened; log.push("one end"); });
  const stopped = inLane({ action: "delete_file" }, stop.signal, async () => { log.push("stopped ran"); });
  const three = inLane({ action: "edit_file" }, signal, async () => { log.push("three"); });
  stop.abort(new Error("stopped"));
  await assert.rejects(stopped, /stopped/);
  await tick();
  assert.deepEqual(log, ["one"]);
  first.open(); await one; await three;
  assert.deepEqual(log, ["one", "one end", "three"]);
});

test("a bot stays named while any of its jobs runs, and only for a while after the last one ends", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let changes = 0;
  const bots = actingBots(() => changes++, 30_000), by = { name: "Ada" };
  bots.acted("cloud", by, true); bots.acted("cloud", by, true);
  bots.acted("cloud", by);
  t.mock.timers.tick(60_000);
  assert.equal([...bots.values()].length, 1, "the second job still runs");
  bots.acted("cloud", by);
  t.mock.timers.tick(29_000);
  assert.equal([...bots.values()].length, 1);
  t.mock.timers.tick(1_000);
  assert.equal([...bots.values()].length, 0);
  assert.equal(changes, 1);
  bots.acted("cloud", by, true); bots.acted("cloud", by, true);
  bots.forgetHeld("cloud", by);
  assert.equal([...bots.values()].length, 1, "a stopped job leaves its sibling's hold");
  bots.forgetHeld("cloud", by);
  assert.equal([...bots.values()].length, 0);
});
