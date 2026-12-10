import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildRecoveryPage, createRegistryRecovery, parseRecoveryUrl, readRegistryStop, RECOVERY_CHOICES, REGISTRY_RECOVERY_ENV, REGISTRY_RETRY_EXIT_CODE,
  REGISTRY_STOP_EXIT_CODE, REGISTRY_STOP_FILE,
} from "./registry-recovery.mjs";

const require = createRequire(import.meta.url);
const { createNativeText, englishText } = require("./native-text.cjs");
const MAIN_SOURCE = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const TOKEN = "ab".repeat(16);
const html = (url) => decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));
const settle = () => new Promise((resolve) => setImmediate(resolve));

function folder(t, stop) {
  const dir = mkdtempSync(path.join(tmpdir(), "omb-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (stop) writeStop(dir, stop);
  return dir;
}
const writeStop = (dir, stop) => writeFileSync(path.join(dir, REGISTRY_STOP_FILE), JSON.stringify({ id: "0123456789abcdef", at: new Date().toISOString(), detail: "the server's own sentence", ...stop }));
const olderCopy = { reason: "newer_generation", gap: 3, choices: ["keep-rows"] };

/** A window as the controller uses one: it remembers the page it was told to load, and hands navigations to the handler. */
function fakeWindow() {
  let current = "http://127.0.0.1:8799/", navigate = null;
  const loads = [], history = { cleared: 0 };
  const win = {
    isDestroyed: () => false,
    loadURL: async (url) => { current = url; loads.push(url); },
    webContents: { on: (name, handler) => { if (name === "will-navigate") navigate = handler; }, getURL: () => current, navigationHistory: { clear() { history.cleared += 1; } } },
  };
  return {
    win, loads, history,
    showing: (url) => { current = url; },
    /** A navigation to `url`, as a click or a script on whatever page is showing would cause. Returns whether it was prevented. */
    go(url) { let prevented = false; navigate?.({ preventDefault() { prevented = true; } }, url); return prevented; },
    press(action) { const token = /omb-recovery:\/\/([0-9a-f]{32})\//.exec(html(current))?.[1]; return this.go(`omb-recovery://${token}/${action}`); },
  };
}

/** A controller with a server that can be started: each start records the environment the child would get. */
function fixture({ down = true, restartResult = () => false } = {}) {
  const starts = [], logs = [], state = { down, quits: 0 };
  let onStart = null;
  const controller = createRegistryRecovery({
    text: englishText, logDir: "/logs", log: (line) => logs.push(line),
    serverDown: () => state.down,
    quit: () => { state.quits += 1; },
    fallbackPage: () => "data:text/html,ordinary-failure-page",
    restart: async () => { await settle(); return onStart ? onStart() : restartResult(); },
  });
  /** What main does for one server start of `dir` that exits with `code`. */
  const start = (dir, code, shell = {}) => {
    const env = controller.childEnv({ PATH: "/bin", ...shell }, dir);
    starts.push({ dir, env });
    controller.forked(dir);
    return code === undefined ? env : (controller.exited(dir, code), env);
  };
  return { controller, starts, logs, state, start, set onStart(run) { onStart = run; } };
}

test("the desktop and the server agree on the file, the exit codes, the variable and the choices", () => {
  const server = readFileSync(new URL("../server/registry-stop.ts", import.meta.url), "utf8");
  assert.match(server, new RegExp(`REGISTRY_STOP_FILE = "${REGISTRY_STOP_FILE}"`));
  assert.match(server, new RegExp(`REGISTRY_STOP_EXIT_CODE = ${REGISTRY_STOP_EXIT_CODE};`));
  assert.match(server, new RegExp(`REGISTRY_RETRY_EXIT_CODE = ${REGISTRY_RETRY_EXIT_CODE};`));
  assert.match(server, new RegExp(`REGISTRY_RECOVERY_CHOICES = \\[${RECOVERY_CHOICES.map((id) => `"${id}"`).join(", ")}\\]`));
  assert.match(readFileSync(new URL("../server/registry-recovery-env.ts", import.meta.url), "utf8"), new RegExp(`REGISTRY_RECOVERY_ENV = "${REGISTRY_RECOVERY_ENV}"`));
  for (const reason of /const RETRY_REASONS = \[([^\]]*)\]/.exec(server)[1].match(/[a-z_]+/g)) assert.ok(readRegistryStopOf({ reason, choices: [] }).retry, reason);
  for (const reason of /const CHOICE_REASONS = \[([^\]]*)\]/.exec(server)[1].match(/[a-z_]+/g)) assert.equal(readRegistryStopOf({ reason, choices: [] }).retry, false, reason);
});

function readRegistryStopOf(stop) {
  const dir = mkdtempSync(path.join(tmpdir(), "omb-recovery-"));
  try { writeStop(dir, stop); return readRegistryStop(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a stop record is read strictly: an id, a known reason, known choices; anything else is no stop", (t) => {
  assert.equal(readRegistryStop(folder(t)), null);
  assert.deepEqual(readRegistryStop(folder(t, { ...olderCopy, choices: ["keep-rows", "rm -rf", "restore-copy", "keep-rows"] })), {
    id: "0123456789abcdef", reason: "newer_generation", retry: false, choices: ["keep-rows", "restore-copy"], detail: "the server's own sentence", gap: 3,
  }, "the server's order is kept: known choices only, each once");
  assert.deepEqual(readRegistryStop(folder(t, { reason: "db_missing", choices: ["take-inline", "put-back", "before-rows", "restore-copy"] })).choices, ["take-inline", "put-back", "before-rows", "restore-copy"]);
  assert.deepEqual(readRegistryStop(folder(t, { ...olderCopy, choices: ["put-back", "keep-rows"], applying: { choice: "restore-copy", stamp: 1 } })), {
    id: "0123456789abcdef", reason: "newer_generation", retry: false, choices: ["put-back"], unfinished: true, detail: "the server's own sentence", gap: 3,
  }, "a started choice that did not finish: only its undo can be pressed");
  assert.deepEqual(readRegistryStop(folder(t, { reason: "busy", choices: ["keep-rows"] })).choices, [], "a try-again stop offers no choice, whatever the file says");
  for (const bad of [{ reason: "something_else", choices: [] }, { ...olderCopy, id: "../../etc" }, { ...olderCopy, id: "" }]) assert.equal(readRegistryStop(folder(t, bad)), null);
  const dir = folder(t);
  writeFileSync(path.join(dir, REGISTRY_STOP_FILE), "{ torn");
  assert.equal(readRegistryStop(dir), null);
});

test("a link is the page's token, an action, and for a choice one of the four ids", () => {
  assert.deepEqual(parseRecoveryUrl(`omb-recovery://${TOKEN}/choose/keep-rows`), { token: TOKEN, action: "choose", choice: "keep-rows" });
  assert.deepEqual(parseRecoveryUrl(`omb-recovery://${TOKEN}/quit`), { token: TOKEN, action: "quit" });
  assert.deepEqual(parseRecoveryUrl(`omb-recovery://${TOKEN}/retry?x=1`), { token: TOKEN, action: "retry" });
  for (const bad of ["omb-recovery://choose/keep-rows", `omb-recovery://${TOKEN}/choose/delete-everything`, `omb-recovery://${TOKEN}/choose`, `omb-recovery://${TOKEN}/quit/now`, "https://example.com", null]) {
    assert.equal(parseRecoveryUrl(bad), null, String(bad));
  }
});

test("the page is in the app's words for every reason and choice, in English and in Portuguese, with nothing a script could ride in on", () => {
  const reasons = ["busy", "read_only", "no_space", "unexpected", "records_unreadable", "db_missing", "db_damaged", "db_newer_version", "db_not_flipped", "missing_active_thread", "newer_record", "newer_generation"];
  for (const text of [englishText, createNativeText({ saved: "pt-br" })]) {
    for (const reason of reasons) {
      for (const choices of [[], RECOVERY_CHOICES]) {
        for (const state of ["choose", "working", "failed"]) {
          const retry = ["busy", "read_only", "no_space", "unexpected"].includes(reason);
          const page = html(buildRecoveryPage({ stop: { id: "a", reason, retry, choices: retry ? [] : choices, detail: `<img src=x onerror=alert(1)> " '`, gap: 2 }, token: TOKEN, logDir: `/tmp/a"b<c`, state }, text));
          assert.doesNotMatch(page, /native\.recovery\./, `${text.language()} ${reason} ${state}: a string is missing`);
          assert.doesNotMatch(page, /<img|<script|onerror=alert\(1\)>/);
          assert.doesNotMatch(page, /\{count\}/);
        }
      }
    }
  }
});

test("a person can act on it: plain words on the buttons, the loss on each choice, a way out that changes nothing", () => {
  const page = html(buildRecoveryPage({ stop: { id: "a", reason: "newer_generation", retry: false, choices: RECOVERY_CHOICES, detail: "registry.db is 3 changes behind", gap: 3 }, token: TOKEN, logDir: "/logs" }, englishText));
  const beforeDetails = page.slice(page.indexOf("<main>"), page.indexOf("<details>")).replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(beforeDetails, /registry\.db|registry\.generation|registry-backups|bots\.before-rows|\.json|SQLite|rows/i, "no internal file name outside the details for support");
  assert.match(page, /Quit without changing anything/);
  assert.match(page, /It is moved there, not deleted\./);
  assert.equal(page.match(/class="lost"/g).length, RECOVERY_CHOICES.length, "every choice says what would be lost");
  const usual = /<a class="choice usual"[^>]*data-choice="([a-z-]+)".*?<\/a>/.exec(page);
  assert.equal(usual[1], "keep-rows");
  assert.match(usual[0], /Usually the right choice/);
  assert.match(usual[0], /You will lose: your most recent changes to conversations \(3\)/);
  assert.deepEqual([...page.matchAll(/data-choice="([a-z-]+)"/g)].map((match) => match[1]), RECOVERY_CHOICES, "the cards are in the order the stop lists them");
  const reversed = html(buildRecoveryPage({ stop: { id: "a", reason: "newer_generation", retry: false, choices: ["keep-rows", "restore-copy"], detail: "", gap: 1 }, token: TOKEN, logDir: "/logs" }, englishText));
  assert.deepEqual([...reversed.matchAll(/data-choice="([a-z-]+)"/g)].map((match) => match[1]), ["keep-rows", "restore-copy"], "the usual choice first, as the server lists it");
  assert.doesNotMatch(reversed, /your 1 most recent changes/);
  assert.match(reversed, /It is missing your most recent changes \(1\)\./);
  for (const restoring of ["restore-copy", "before-rows"]) {
    assert.match(new RegExp(`data-choice="${restoring}".*?</a>`).exec(page)[0], /Conversations you deleted since then may come back, empty\./, restoring);
  }
  assert.match(/data-choice="put-back".*?<\/a>/.exec(page)[0], /Undo my last choice here.*You will lose: nothing\./);
  assert.doesNotMatch(page, /most recent conversation/);
  const stuck = html(buildRecoveryPage({ stop: { id: "a", reason: "newer_generation", retry: false, unfinished: true, choices: ["put-back"], detail: "", gap: 3 }, token: TOKEN, logDir: "/logs" }, englishText));
  assert.match(stuck, /A choice you made here earlier could not be finished/);
  assert.deepEqual([...stuck.matchAll(/data-choice="([a-z-]+)"/g)].map((match) => match[1]), ["put-back"]);
  assert.match(stuck, /Nothing more changes until you choose\./);
  assert.doesNotMatch(stuck, /Nothing has been changed/, "a choice has already moved something");
  const stuckNoUndo = html(buildRecoveryPage({ stop: { id: "a", reason: "newer_generation", retry: false, unfinished: true, choices: [], detail: "", gap: 3 }, token: TOKEN, logDir: "/logs" }, englishText));
  assert.match(stuckNoUndo, /Nothing was deleted\./);
  assert.doesNotMatch(stuckNoUndo, /Nothing has been changed/);
  assert.match(page, /Nothing more changes until you choose\./, "a page that offers the undo");
  assert.match(reversed, /Nothing has been changed, and nothing changes until you choose\./, "an ordinary choices page keeps the stronger line");
  assert.match(/data-choice="take-inline".*?<\/a>/.exec(page)[0], /Conversations you deleted earlier may come back, empty\./);
  assert.match(page, /<details><summary>Details for support<\/summary><p>newer_generation: registry\.db is 3 changes behind/);

  const retry = html(buildRecoveryPage({ stop: { id: "a", reason: "no_space", retry: true, choices: [], detail: "" }, token: TOKEN, logDir: "/logs" }, englishText));
  assert.match(retry, /Nothing is wrong with your conversations, and nothing was changed\./);
  assert.match(retry, /Try again/);
  assert.doesNotMatch(retry, /data-choice=/, "a stop that passes offers no restore");
  const none = html(buildRecoveryPage({ stop: { id: "a", reason: "db_missing", retry: false, choices: [], detail: "" }, token: TOKEN, logDir: "/logs" }, englishText));
  assert.match(none, /There is no earlier copy on this computer to go back to/);
  assert.doesNotMatch(none, /data-choice=/);
  const working = html(buildRecoveryPage({ stop: { id: "a", reason: "db_missing", retry: false, choices: ["before-rows"], detail: "" }, token: TOKEN, logDir: "/logs", state: "working" }, englishText));
  assert.match(working, /Working on it/);
  assert.doesNotMatch(working, /omb-recovery:\/\//, "nothing to press while a choice is applied");
});

test("the page is shown only for a folder whose server this process saw stop in this run", (t) => {
  const f = fixture(), w = fakeWindow();
  const stale = folder(t, olderCopy);
  assert.equal(f.controller.show(w.win, stale), false, "a registry-stop.json left by an earlier run is not a stop of this one");
  f.start(stale, 1);
  assert.equal(f.controller.show(w.win, stale), false, "nor when this run's start failed some other way (a slow boot, a refused data format)");
  f.start(stale, REGISTRY_STOP_EXIT_CODE);
  assert.equal(f.controller.show(w.win, stale), true);
  assert.equal(f.controller.show(fakeWindow().win, folder(t, olderCopy)), false, "another folder's file means nothing here");
  f.start(stale, undefined);
  assert.equal(f.controller.stopFor(stale), null, "a new start of the folder ends what the last one left");
  const mismatch = folder(t, olderCopy);
  f.start(mismatch, REGISTRY_RETRY_EXIT_CODE);
  assert.equal(f.controller.stopFor(mismatch), null, "the exit code and the record must tell the same story: a stop that needs a choice is never a 74");
});

test("a navigation from any page, with no stop: nothing restarts and no server start carries a choice (the reviewer's proof 1)", async (t) => {
  const f = fixture({ down: false }), w = fakeWindow();
  const dir = folder(t);
  f.controller.show(w.win, dir);
  assert.equal(w.go("omb-recovery://choose/before-rows"), false, "no handler is even attached to a window that never showed the page");
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  writeStop(dir, olderCopy);
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  w.showing("http://127.0.0.1:8799/"); // the app's own page is showing again
  for (const url of ["omb-recovery://choose/before-rows", `omb-recovery://${TOKEN}/choose/keep-rows`, `omb-recovery://${TOKEN}/retry`]) {
    assert.equal(w.go(url), true, "the scheme is never navigated to");
  }
  await settle();
  assert.equal(f.starts.length, 2, "no server was started");
  assert.equal(REGISTRY_RECOVERY_ENV in f.start(dir, undefined), false);
});

test("a press is refused unless it carries this page's token, from this page, for a choice it offers, with no server running (proof 2)", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, { ...olderCopy, choices: ["restore-copy"] });
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  const refused = async (why, act) => { const before = f.starts.length; act(); await settle(); await settle(); assert.equal(f.starts.length, before, why); assert.match(f.logs.at(-1), /a press was ignored/, why); };
  await refused("a choice that was not offered", () => w.press("choose/take-inline"));
  await refused("another token", () => w.go(`omb-recovery://${TOKEN}/choose/restore-copy`));
  await refused("retry on a stop that needs a choice", () => w.press("retry"));
  const page = w.loads.at(-1);
  w.showing(`${page}#`);
  await refused("not the page this window was given", () => w.go(`omb-recovery://${/omb-recovery:\/\/([0-9a-f]{32})\//.exec(html(page))[1]}/choose/restore-copy`));
  w.showing(page);
  f.state.down = false;
  await refused("a server is running", () => w.press("choose/restore-copy"));
  f.state.down = true;
  f.controller.forked(dir); // some other start of this folder has a child
  await refused("a server is starting", () => w.press("choose/restore-copy"));
});

test("only a stop that needs a person ends the supervisor's retries; a try-again stop does not", (t) => {
  const f = fixture();
  const choice = folder(t, olderCopy), passing = folder(t, { reason: "busy", choices: [] }), repeated = folder(t, { reason: "unexpected", choices: [], repeats: 3 });
  f.start(choice, REGISTRY_STOP_EXIT_CODE);
  f.start(passing, REGISTRY_RETRY_EXIT_CODE);
  f.start(repeated, REGISTRY_STOP_EXIT_CODE);
  assert.deepEqual([f.controller.stopFor(choice).needsPerson, f.controller.stopFor(passing).needsPerson, f.controller.stopFor(repeated).needsPerson], [true, false, true]);
  assert.equal(f.controller.stopFor(repeated).retry, true, "an unexpected error that keeps coming back still shows Try again, pressed by a person");
  assert.match(MAIN_SOURCE, /if \(stopped && registryRecovery\.stopFor\(dataDir\)\?\.needsPerson\) return \{ proc: null, reason: "registry-stop", abort: true \};/);
});

test("a fork that throws leaves no folder marked as starting: the page can still be pressed", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, olderCopy);
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  f.controller.childEnv({}, dir); // the environment was built, and then the fork threw: no child, no exit
  writeStop(dir, olderCopy);
  f.controller.exited("another-folder", 1);
  assert.equal(f.controller.stopFor(dir), null, "that start of the folder ended what was shown");
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  f.onStart = () => { f.start(dir, undefined); return true; };
  w.press("choose/keep-rows");
  await settle(); await settle();
  assert.equal(f.starts.at(-1).env[REGISTRY_RECOVERY_ENV], "keep-rows:0123456789abcdef");
  assert.ok(MAIN_SOURCE.indexOf("registryRecovery.forked(dataDir);") > MAIN_SOURCE.indexOf("utilityProcess.fork(entry"), "marked only once the fork returned");
});

test("each page replaces the window's history, so Back never shows an earlier page of the flow", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, olderCopy);
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  await settle();
  assert.equal(w.history.cleared, 1);
  f.onStart = () => { f.start(dir, REGISTRY_STOP_EXIT_CODE); return false; };
  w.press("choose/keep-rows");
  await settle(); await settle(); await settle();
  assert.equal(w.loads.length, 3, "choices, working, choices again");
  assert.equal(w.history.cleared, 3);
});

test("a press shows that it was taken, starts the server once with the choice and the stop's id, and the choice is spent", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, olderCopy);
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  f.onStart = () => { f.start(dir, undefined); return true; };
  assert.equal(w.press("choose/keep-rows"), true);
  assert.match(html(w.loads.at(-1)), /Working on it/, "feedback at once");
  w.go(`omb-recovery://${TOKEN}/choose/keep-rows`);
  await settle(); await settle();
  assert.equal(f.starts.length, 2, "a second press while it works starts nothing more");
  assert.deepEqual(f.starts.at(-1), { dir, env: { PATH: "/bin", [REGISTRY_RECOVERY_ENV]: "keep-rows:0123456789abcdef" } });
  assert.equal(REGISTRY_RECOVERY_ENV in f.start(dir, undefined), false, "the next start of the folder carries nothing");
});

test("the choice goes only to the folder it was made for, and does not outlive its one start (proof 3)", async (t) => {
  const f = fixture(), w = fakeWindow();
  const a = folder(t, olderCopy), b = folder(t);
  f.start(a, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, a);
  let release;
  f.onStart = () => new Promise((resolve) => { release = resolve; });
  w.press("choose/keep-rows");
  await settle(); await settle();
  assert.equal(REGISTRY_RECOVERY_ENV in f.start(b, undefined), false, "a start of another folder in the gap takes nothing");
  release(false); // the restart returned without ever starting a child for A
  await settle(); await settle();
  assert.equal(REGISTRY_RECOVERY_ENV in f.start(a, undefined), false, "and the choice is gone with the restart it was for");
});

test("a variable inherited from the shell that launched the app never reaches a server (finding 5)", (t) => {
  const f = fixture();
  const env = f.start(folder(t), undefined, { [REGISTRY_RECOVERY_ENV]: "before-rows:0123456789abcdef" });
  assert.equal(REGISTRY_RECOVERY_ENV in env, false);
});

test("when a choice does not work the page says so and offers the choices again; without a stop the ordinary page returns", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, { reason: "db_missing", choices: ["before-rows", "take-inline"] });
  f.start(dir, REGISTRY_STOP_EXIT_CODE);
  f.controller.show(w.win, dir);
  f.onStart = () => {
    writeStop(dir, { reason: "db_missing", choices: ["before-rows", "take-inline"], failed: { choice: "before-rows", detail: "the copy is not whole", at: new Date().toISOString() } });
    f.start(dir, REGISTRY_STOP_EXIT_CODE);
    return false;
  };
  w.press("choose/before-rows");
  await settle(); await settle(); await settle();
  const page = html(w.loads.at(-1));
  assert.match(page, /That didn&#39;t work, and nothing was changed\. You can try again or choose something else\./);
  assert.match(page, /data-choice="take-inline"/);

  f.onStart = () => { f.start(dir, 1); return false; };
  w.press("choose/take-inline");
  await settle(); await settle(); await settle();
  assert.equal(w.loads.at(-1), "data:text/html,ordinary-failure-page");
});

test("Quit changes nothing; Try again restarts with no choice, and only for a stop that passes", async (t) => {
  const f = fixture(), w = fakeWindow();
  const dir = folder(t, { reason: "no_space", choices: [] });
  f.start(dir, REGISTRY_RETRY_EXIT_CODE);
  assert.equal(f.controller.show(w.win, dir), true);
  w.press("quit");
  assert.equal(f.state.quits, 1);
  assert.equal(f.starts.length, 1);
  f.onStart = () => { f.start(dir, undefined); return true; };
  w.press("retry");
  await settle(); await settle();
  assert.deepEqual(f.starts.at(-1).env, { PATH: "/bin" });
});

test("main gives every server start its folder's environment through the controller, and tells it of every exit", () => {
  assert.match(MAIN_SOURCE, /registryRecovery\.childEnv\(childEnv, dataDir\);/);
  assert.ok(MAIN_SOURCE.indexOf("registryRecovery.childEnv(childEnv, dataDir)") < MAIN_SOURCE.indexOf("utilityProcess.fork(entry"), "before the child is forked");
  assert.match(MAIN_SOURCE, /proc\.once\("exit", \(code\) => \{\s+exited = true;\s+registryRecovery\.exited\(dataDir, code\);/);
  assert.match(MAIN_SOURCE, /serverDown: \(\) => !serverReady && !serverProc,/);
  assert.match(MAIN_SOURCE, /if \(!serverReady && registryRecovery\.show\(win, runningDataDir \?\? desktopDataDir\(\)\)\) return win;/);
  assert.match(MAIN_SOURCE, /!registryRecovery\.stopFor\(bootDataDir\) && bootDataDir !== desktopDataDir\(\)/, "a folder that asks for a choice is not swapped for the default one");
});
