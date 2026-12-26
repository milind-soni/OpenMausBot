import { EventEmitter } from "node:events";
import { promptMacApproval } from "./speech-enrollment-prompt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, randomUUID } from "node:crypto";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMacEnrollment } from "./speech-enrollment.mjs";

async function setup(t, desktop) {
  const dir = await mkdtemp(join(tmpdir(), "speech-mac-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const abort = new AbortController();
  const origin = desktop ? "http://127.0.0.1:8798" : "https://one.example";
  const server = desktop ?? origin;
  const auth = { kind: "session", email: "one@example.test", id: randomUUID() };
  const challenge = { server, match: "123456" };
  const receipt = { registration: randomUUID() };
  const requests = [];
  const encryption = {
    available: async () => true,
    encrypt: text => Buffer.from(text).map(byte => byte ^ 37),
    decrypt: data => ({ result: data.map(byte => byte ^ 37).toString() }),
  };
  const options = { dir, encryption, prompt: async detail => {
    assert.equal(detail.server, server);
    assert.equal(detail.match, challenge.match);
    return "12345678";
  } };
  const call = { signal: abort.signal, current: () => !abort.signal.aborted };
  async function fetch(url, init) {
    assert.equal(init.redirect, "error");
    assert.equal(new URL(url).origin, origin);
    const path = new URL(url).pathname;
    requests.push({ path, data: init.body && JSON.parse(init.body) });
    if (path === "/api/auth/session") return Response.json(auth);
    if (path === "/api/speech/devices/status") return Response.json(options.status ?? { active: true });
    if (path === "/api/speech/devices/begin") return Response.json(challenge);
    assert.equal(path, "/api/speech/devices/finish");
    return Response.json(receipt);
  }
  return { options, requests, auth, challenge, receipt, abort, run: () => createMacEnrollment(options)(origin, call, fetch, desktop) };
}

test("trust survives restart for only the approved account and server", async t => {
  const { run, auth, requests, receipt, options } = await setup(t);
  const mac = await run();
  assert.equal(mac.registration, receipt.registration);
  const publicKey = createPublicKey(mac.privateKey).export({ type: "spki", format: "der" }).toString("base64");
  const posts = requests.filter(r => r.data);
  assert.deepEqual(posts.map(r => r.data), [
    { session: auth.id, device: mac.device, publicKey },
    { session: auth.id, device: mac.device, publicKey, match: "123456", proof: "12345678" },
  ]);
  const [file] = await readdir(options.dir);
  assert.equal((await readFile(join(options.dir, file))).includes("PRIVATE KEY"), false);
  assert.equal((await run()).device, mac.device);
  assert.deepEqual(requests.filter(r => r.data).slice(2), [{ path: "/api/speech/devices/status",
    data: { session: auth.id, device: mac.device, registration: receipt.registration } }]);
  auth.email = "two@example.test";
  assert.notEqual((await run()).device, mac.device);
});

for (const reason of ["wrong origin", "invalid match", "cancel", "navigation", "account change", "locked", "hosted", "bad receipt"]) {
  test("no saved trust on " + reason, async t => {
    const { run, challenge, receipt, options, auth, abort, requests } = await setup(t);
    if (reason === "wrong origin") challenge.server = "https://two.example";
    if (reason === "invalid match") challenge.match = 123456;
    if (reason === "cancel") options.prompt = async () => null;
    if (reason === "navigation") options.prompt = async () => { abort.abort(); return "12345678"; };
    if (reason === "account change") options.prompt = async () => { auth.id = randomUUID(); return "12345678"; };
    if (reason === "locked") options.encryption.available = async () => false;
    if (reason === "hosted") auth.hosted = true;
    if (reason === "bad receipt") receipt.registration = "invalid";
    await assert.rejects(run);
    assert.deepEqual(await readdir(options.dir), []);
    if (reason !== "bad receipt") assert.ok(!requests.some(r => r.path.endsWith("/finish")));
  });
}

test("an ambiguous device status never starts a new enrollment", async t => {
  const { run, options, requests } = await setup(t);
  const mac = await run();
  options.status = { active: "false" };
  await assert.rejects(run, /Mac approval unavailable/);
  options.status = { active: true };
  assert.equal((await run()).device, mac.device);
  assert.equal(requests.filter(r => r.path.endsWith("/begin")).length, 1);
});

test("team enrollment excludes personal Cloud, guests and incomplete memberships", async t => {
  const { run, auth, requests } = await setup(t);
  auth.cloudHome = true;
  await assert.rejects(run);
  auth.team = { id: "one", role: "unknown" };
  await assert.rejects(run);
  auth.team.role = "member";
  auth.cloudGuest = true;
  await assert.rejects(run);
  assert.ok(requests.every(r => !r.data));
});

test("Mac trust is separate per team and cannot follow a team switch during approval", async t => {
  const { run, auth, options, requests } = await setup(t);
  auth.cloudHome = true;
  auth.team = { id: "one", role: "member" };
  const first = await run();
  auth.team.id = "two";
  options.prompt = async () => { auth.team.id = "one"; return "12345678"; };
  await assert.rejects(run);
  assert.equal(requests.filter(r => r.path.endsWith("/finish")).length, 1);
  assert.equal((await run()).device, first.device);
});

test("portal approval requires live eligibility and cannot reuse self-hosted trust", async t => {
  const { run, auth, options, requests } = await setup(t);
  const local = await run();
  auth.hosted = true;
  auth.speechPortal = true;
  auth.cloudGuest = true;
  await assert.rejects(run, /Mac approval unavailable/);
  delete auth.cloudGuest;
  options.prompt = async () => { delete auth.speechPortal; return "12345678"; };
  await assert.rejects(run, /Mac approval unavailable/);
  assert.equal(requests.filter(r => r.path.endsWith("/finish")).length, 1);
  auth.speechPortal = true;
  options.prompt = async () => "12345678";
  assert.notEqual((await run()).device, local.device);
});

test("personal approval needs the owner cookie throughout and cannot reuse self-hosted trust", async t => {
  const { run, auth, options, requests } = await setup(t);
  const local = await run();
  Object.assign(auth, { owner: auth.email, cloudHome: true, scopes: ["admin", "client"], via: "cookie" });
  delete auth.email;
  await assert.rejects(run);
  auth.speechOwner = true;
  auth.via = "bearer";
  await assert.rejects(run);
  auth.via = "cookie";
  auth.cloudGuest = true;
  await assert.rejects(run);
  delete auth.cloudGuest;
  options.prompt = async () => { auth.owner = "changed@example.test"; return "12345678"; };
  await assert.rejects(run);
  assert.equal(requests.filter(r => r.path.endsWith("/finish")).length, 1);
  auth.owner = "one@example.test";
  options.prompt = async () => "12345678";
  assert.notEqual((await run()).device, local.device);
});

test("disconnect closes the isolated Mac approval prompt without submitting a code", async () => {
  const controller = new AbortController();
  const shown = Promise.withResolvers();
  let destroyed = false;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      assert.equal(options.modal, true);
      assert.equal(options.webPreferences.sandbox, true);
      assert.equal(options.webPreferences.nodeIntegration, false);
    }
    webContents = {
      setWindowOpenHandler() {},
      async loadURL(url) { assert.ok(url.startsWith("data:text/html")); },
      on() {},
      executeJavaScript(script) {
        assert.ok(script.includes("https://voice.example\\n123456"));
        return new Promise(() => {});
      },
    };
    show() { shown.resolve(); }
    isDestroyed() { return destroyed; }
    destroy() { destroyed = true; this.emit("closed"); }
  }
  const options = { BrowserWindow, parent: { isDestroyed: () => false }, t: key => key };
  const pending = promptMacApproval(options, {
    server: "https://voice.example", match: "123456", signal: controller.signal,
  });
  await Promise.race([shown.promise, pending.then(() => assert.fail("prompt closed before display"))]);
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(destroyed, true);
});

test("the paired Mac checks the desktop identity before asking for the matching email", async t => {
  const host = "desktop:" + "ab".repeat(16);
  const { run, challenge, requests } = await setup(t, host);
  challenge.server = "desktop:" + "cd".repeat(16);
  await assert.rejects(run);
  assert.equal(requests.length, 2);
  challenge.server = host;
  assert.equal((await run()).server, host);
});

test("Mac sign-in accepts the spaced email code and submits exactly eight digits", async () => {
  const { Window } = await import("happy-dom");
  const { runInNewContext } = await import("node:vm");
  const window = new Window();
  const { document } = window;
  class BrowserWindow extends EventEmitter {
    webContents = {
      setWindowOpenHandler() {},
      on() {},
      async loadURL(url) { document.write(decodeURIComponent(url.slice(url.indexOf(",") + 1))); },
      executeJavaScript(script) { return runInNewContext(script, { document }); },
    };
    isDestroyed() { return false; }
    destroy() { window.close(); }
    show() {
      const field = document.querySelector("input");
      const approve = document.querySelector("#approve");
      const enter = value => {
        field.value = field.maxLength < 0 ? value : value.slice(0, field.maxLength);
        field.dispatchEvent(new window.Event("input"));
      };
      for (const invalid of ["   ", "1234567", "1234x678", "123456789"]) {
        enter(invalid);
        assert.equal(approve.disabled, true);
      }
      enter("12345678");
      assert.equal(approve.disabled, false);
      enter("1234 5678");
      assert.equal(approve.disabled, false);
      approve.click();
    }
  }
  const answer = await promptMacApproval({ BrowserWindow, parent: { isDestroyed: () => false }, t: key => key }, {
    server: "https://voice.example", step: "code", signal: new AbortController().signal,
  });
  assert.equal(answer, "12345678");
});
