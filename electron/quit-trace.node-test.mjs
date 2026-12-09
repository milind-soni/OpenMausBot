// Issue #9263: a voluntary exit loop needs its requester named at the moment quit is called, not in before-quit.
import assert from "node:assert/strict";
import { test } from "node:test";

import { installQuitTrace } from "./quit-trace.mjs";

const fakeApp = () => ({
  quit: () => "quit",
  exit: (code) => `exit ${code}`,
  relaunch: (options) => `relaunch ${JSON.stringify(options)}`,
});

test("names the caller when quit is requested and still quits", () => {
  const app = fakeApp();
  const lines = [];
  const trace = installQuitTrace({ app, log: (line) => lines.push(line) });
  assert.equal(app.quit(), "quit");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[quit-trace\] app\.quit\(\) requested from:/);
  // The stack names the frame that called quit, which before-quit can never recover.
  assert.match(lines[0], /quit-trace\.node-test\.mjs/);
  assert.equal(typeof trace.originals.quit, "function");
});

test("wraps exit and relaunch with their arguments", () => {
  const app = fakeApp();
  const lines = [];
  installQuitTrace({ app, log: (line) => lines.push(line) });
  assert.equal(app.exit(7), "exit 7");
  assert.match(lines[0], /app\.exit\(7\) requested from:/);
  assert.equal(app.relaunch({ args: ["--x"] }), 'relaunch {"args":["--x"]}');
  assert.match(lines[1], /app\.relaunch\({"args":\["--x"\]}\) requested from:/);
});

test("a signal is named before the quit it triggers", () => {
  const app = fakeApp();
  const lines = [];
  const trace = installQuitTrace({ app, log: (line) => lines.push(line) });
  trace.signal("SIGTERM");
  app.quit();
  assert.match(lines[0], /app\.signal SIGTERM\(\) requested from:/);
  assert.match(lines[1], /app\.quit\(\) requested from:/);
});

test("a logging failure never blocks the quit", () => {
  const app = fakeApp();
  installQuitTrace({ app, log: () => { throw new Error("log sink gone"); } });
  assert.equal(app.quit(), "quit");
  assert.equal(app.exit(), "exit undefined");
});

test("a missing method is left alone", () => {
  const app = { quit: () => "quit" };
  const trace = installQuitTrace({ app, log: () => {} });
  assert.equal(trace.originals.exit, null);
  assert.equal(app.quit(), "quit");
});
