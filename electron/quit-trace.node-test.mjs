// A voluntary exit needs its requester named when quit is called: `before-quit` runs after the stack is gone.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("wraps exit with its arguments, but a relaunch keeps its arguments out of the log", () => {
  const app = fakeApp();
  const lines = [];
  installQuitTrace({ app, log: (line) => lines.push(line) });
  assert.equal(app.exit(7), "exit 7");
  assert.match(lines[0], /app\.exit\(7\) requested from:/);
  const deepLink = { args: ["openmausbot://install?url=https%3A%2F%2Fexample.test%2Fpkg%3Ftoken%3Dsecret"] };
  // Electron still receives the arguments; only the log line leaves them out.
  assert.equal(app.relaunch(deepLink), `relaunch ${JSON.stringify(deepLink)}`);
  assert.match(lines[1], /app\.relaunch\(<arguments omitted>\) requested from:/);
  assert.doesNotMatch(lines[1], /token|install/);
});

test("a synchronous sink lands the exit trace before exit runs", () => {
  const file = join(tmpdir(), `quit-trace-sync-${randomUUID()}.log`);
  const app = fakeApp();
  installQuitTrace({ app, log: (line) => appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`) });
  assert.equal(app.exit(3), "exit 3");
  assert.match(readFileSync(file, "utf8"), /\[quit-trace\] app\.exit\(3\) requested from:/);
  rmSync(file, { force: true });
});

test("each signal names itself before the quit it triggers", () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const app = fakeApp();
    const lines = [];
    installQuitTrace({ app, log: (line) => lines.push(line) });
    process.emit(signal);
    app.quit();
    assert.match(lines[0], new RegExp(`app\\.signal ${signal}\\(\\) requested from:`));
    assert.doesNotMatch(lines[0], /SIGINT\/SIGTERM/);
    assert.match(lines[1], /app\.quit\(\) requested from:/);
  }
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
