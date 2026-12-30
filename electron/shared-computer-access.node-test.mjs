import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import { mkdtemp, mkdir, stat, realpath, writeFile, readFile, rm, symlink, link } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { executeSharedOperation, sharedCommand, createSharedCua } from "./shared-computer-access.mjs";
import { createComputerSharing, validateSharedFolders } from "./computer-sharing.mjs";

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omb-shared-access-")));
  // Windows keeps a just-ended shell's working folder busy for a moment after the command's result.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const folder = { id: randomUUID(), name: "Fixture", path: dir, write: false };
  const grant = { enabled: true, folders: [folder], terminal: false, computer: false };
  const run = async operation => executeSharedOperation(grant, { folder_id: folder.id, ...operation }, new AbortController().signal);
  return { dir, folder, grant, run };
}
const payload = result => JSON.parse(result.content[0].text);

/** APFS and NTFS fold case, APFS also folds Unicode normalization, ext4 folds neither. */
async function spellings(dir) {
  const probe = path.join(dir, "Probe-\u00c9");
  await mkdir(probe);
  const reaches = async candidate => { try { await stat(candidate); return true; } catch { return false; } };
  const folded = { case: await reaches(path.join(dir, "probe-\u00c9")), normalization: await reaches(path.join(dir, "Probe-E\u0301")) };
  await rm(probe, { recursive: true, force: true });
  return folded;
}

/** Polls past the queued work fail, so the loop backs off instead of spinning; closing the controller ends the backoff. */
function stubWorkspace() {
  const sessionId = randomUUID();
  const environmentId = randomUUID();
  const env = { id: "fixture-workspace", name: "Fixture", origin: "https://workspace.test" };
  const json = value => ({ ok: true, status: 200, body: (async function* () { yield Buffer.from(JSON.stringify(value)); })() });
  const state = { connected: null, work: [], results: [] };
  let deliver, settle = () => {};
  state.delivered = new Promise(resolve => { deliver = resolve; });
  /** Every result, in the order the jobs were answered, once `count` have arrived. */
  state.answered = count => new Promise(resolve => { settle = () => { if (state.results.length >= count) resolve(state.results); }; settle(); });
  const fetchImpl = async (url, init) => {
    const route = new URL(url).pathname;
    if (route === "/api/auth/session") return json({ kind: "session", id: sessionId });
    if (route === "/.well-known/openmausbot/environment") return json({ environmentId, capabilities: { sharedComputers: true } });
    const body = init?.body ? JSON.parse(init.body) : {};
    if (route === "/api/shared-computers/connect") { state.connected = body; return json({}); }
    if (route.endsWith("/poll")) {
      const operation = state.work.shift();
      if (!operation) throw new Error("fixture workspace has no more work");
      return json({ job: { id: randomUUID(), operation: { computer_id: state.connected.id, folder_id: state.connected.folders[0]?.id, ...operation } } });
    }
    if (route.endsWith("/lease")) return json({ active: true });
    if (route.endsWith("/result")) { deliver(body.result); state.results.push(body.result); settle(); return json({}); }
    if (route.endsWith("/disconnect")) return json({});
    throw new Error(`fixture workspace has no route ${route}`);
  };
  return { env, fetchImpl, state };
}

test("legacy insecure saved addresses never receive sharing credentials", async t => {
  const { dir } = await fixture(t);
  let calls = 0;
  const sharing = createComputerSharing({ file: path.join(dir, "profile", "sharing.json"), environments: () => [], enabled: async () => true, cuaConnection: async () => null, fetch: async () => { calls++; throw new Error("unexpected network"); } });
  t.after(() => sharing.close());
  await assert.rejects(sharing.observe({ id: "old", origin: "http://old-server.example", name: "Legacy" }), /HTTPS/);
  assert.equal(calls, 0);
});

test("a server on the person's own network is reached over plain http", async t => {
  const { dir } = await fixture(t);
  const asked = [];
  const sharing = createComputerSharing({ file: path.join(dir, "profile", "sharing.json"), environments: () => [], enabled: async () => true, cuaConnection: async () => null, fetch: async (url) => { asked.push(new URL(url).origin); throw new Error("fixture offline"); } });
  t.after(() => sharing.close());
  await sharing.observe({ id: "lan", origin: "http://192.168.1.20:8799", name: "Kitchen box" }).catch(() => {});
  assert.deepEqual([...new Set(asked)], ["http://192.168.1.20:8799"]);
});

test("saved grants and stale consent cannot bypass a disabled or unavailable local gate", async t => {
  const { dir, folder } = await fixture(t);
  const env = { id: "saved", origin: "https://workspace.fixture.example", name: "Saved" };
  const info = { sessionId: randomUUID(), environmentId: randomUUID() };
  const file = path.join(dir, "sharing.json");
  await writeFile(file, JSON.stringify({ version: 1, records: { [env.id]: { ...info, id: randomUUID(), secret: "a".repeat(64), enabled: true, folders: [folder], terminal: false, computer: false } } }));
  const original = await readFile(file, "utf8");
  for (const enabled of [undefined, async () => false, async () => { throw new Error("local server unavailable"); }]) {
    let calls = 0;
    const sharing = createComputerSharing({ file, environments: () => [env], enabled, cuaConnection: async () => null, fetch: async () => { calls++; throw new Error("must not contact remote"); } });
    t.after(() => sharing.close());
    sharing.start();
    await assert.rejects(sharing.save(env, { folders: [folder], terminal: false, computer: false }, info), /turned off/);
    assert.equal(calls, 0);
    assert.equal(await readFile(file, "utf8"), original, "disabled consent cannot replace the stored grant");
    assert.notEqual(sharing.state(env.id).connected, true);
  }
});

test("selected folders are read-only; writes require an explicit grant and fresh hash", async t => {
  const { dir, folder, run } = await fixture(t);
  await writeFile(path.join(dir, "note.txt"), "hello 🌱");
  assert.equal(payload(await run({ action: "list_files" })).entries[0].name, "note.txt");
  const original = payload(await run({ action: "read_file", path: "note.txt" }));
  assert.equal(original.content, "hello 🌱");
  await assert.rejects(run({ action: "write_file", path: "note.txt", content: "changed" }), /read-only/);
  folder.write = true;
  await assert.rejects(run({ action: "write_file", path: "note.txt", content: "changed" }), /EEXIST/);
  await assert.rejects(run({ action: "write_file", path: "note.txt", content: "changed", expected_sha256: "0".repeat(64) }), /File changed/);
  await run({ action: "write_file", path: "note.txt", content: "ok", expected_sha256: original.sha256 });
  assert.equal(await readFile(path.join(dir, "note.txt"), "utf8"), "ok");
  await run({ action: "write_file", path: "new.txt", content: "new" });
  assert.equal(await readFile(path.join(dir, "new.txt"), "utf8"), "new");
});

test("a passage is edited, lines appended and a file deleted only where writes are lent, guarded like an overwrite", async t => {
  const { dir, folder, run } = await fixture(t);
  await writeFile(path.join(dir, "rules.md"), "keep\nWhere: Mac\nkeep\n");
  await writeFile(path.join(dir, "old.tmp"), "");
  await assert.rejects(run({ action: "edit_file", path: "rules.md", old_text: "Where: Mac", new_text: "Where: Cloud" }), /read-only/);
  await assert.rejects(run({ action: "append_file", path: "log.txt", content: "x" }), /read-only/);
  await assert.rejects(run({ action: "delete_file", path: "old.tmp", expected_sha256: "0".repeat(64) }), /read-only/);
  folder.write = true;

  const edited = payload(await run({ action: "edit_file", path: "rules.md", old_text: "Where: Mac", new_text: "Where: Cloud" }));
  assert.equal(await readFile(path.join(dir, "rules.md"), "utf8"), "keep\nWhere: Cloud\nkeep\n");
  assert.equal(edited.sha256, payload(await run({ action: "read_file", path: "rules.md" })).sha256);
  await assert.rejects(run({ action: "edit_file", path: "rules.md", old_text: "keep", new_text: "x" }), /more than once/);
  await assert.rejects(run({ action: "edit_file", path: "rules.md", old_text: "absent", new_text: "x" }), /not found/);
  await assert.rejects(run({ action: "edit_file", path: "rules.md", old_text: "Where", new_text: "x", expected_sha256: "0".repeat(64) }), /File changed/);
  await assert.rejects(run({ action: "edit_file", path: "missing.md", old_text: "a", new_text: "b" }), /ENOENT/);
  await writeFile(path.join(dir, "picture.bin"), Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(run({ action: "edit_file", path: "picture.bin", old_text: "a", new_text: "b" }), /text files only/);

  await run({ action: "append_file", path: "data/log.jsonl", content: "one\n" });
  const appended = payload(await run({ action: "append_file", path: "data/log.jsonl", content: "two\n" }));
  assert.equal(await readFile(path.join(dir, "data", "log.jsonl"), "utf8"), "one\ntwo\n");
  assert.equal(appended.sha256, payload(await run({ action: "read_file", path: "data/log.jsonl" })).sha256);
  await assert.rejects(run({ action: "append_file", path: "data/log.jsonl", content: "x".repeat(256 * 1024 + 1) }), /256 KiB/);
  await assert.rejects(run({ action: "edit_file", path: "rules.md", old_text: "Where", new_text: "x".repeat(256 * 1024 + 1) }), /256 KiB/);

  await assert.rejects(run({ action: "delete_file", path: "old.tmp" }), /expected_sha256/);
  await assert.rejects(run({ action: "delete_file", path: "old.tmp", expected_sha256: "0".repeat(64) }), /File changed since it was read/);
  await mkdir(path.join(dir, "folder"));
  const seenFolder = { action: "delete_file", path: "folder", expected_sha256: "0".repeat(64) };
  await assert.rejects(run(seenFolder));
  assert.ok((await stat(path.join(dir, "folder"))).isDirectory(), "a folder is never deleted");
  const seen = payload(await run({ action: "read_file", path: "old.tmp" }));
  assert.deepEqual(payload(await run({ action: "delete_file", path: "old.tmp", expected_sha256: seen.sha256 })), { deleted: true });
  await assert.rejects(stat(path.join(dir, "old.tmp")), { code: "ENOENT" });

  if (process.platform !== "win32") {
    const outside = path.join(await realpath(await mkdtemp(path.join(tmpdir(), "omb-outside-"))), "secret.txt");
    t.after(() => rm(path.dirname(outside), { recursive: true, force: true }));
    await writeFile(outside, "kept");
    await symlink(outside, path.join(dir, "pointer.txt"));
    await assert.rejects(run({ action: "delete_file", path: "pointer.txt", expected_sha256: "0".repeat(64) }));
    await assert.rejects(run({ action: "append_file", path: "pointer.txt", content: "x" }));
    assert.equal(await readFile(outside, "utf8"), "kept", "a link is never followed out of the folder");
  }
  await assert.rejects(run({ action: "append_file", path: ".git/config", content: "x" }), /inside \.git/);
  await assert.rejects(run({ action: "delete_file", path: ".git/HEAD", expected_sha256: "0".repeat(64) }), /inside \.git/);
});

test("a new file's missing folders are made inside the shared folder, never in a read-only, protected or linked one", async t => {
  const { dir, folder, grant, run } = await fixture(t);
  const piece = "articles/pieces/relationship-with-money";
  await assert.rejects(run({ action: "write_file", path: `${piece}/brief.md`, content: "brief" }), /read-only/);
  await assert.rejects(stat(path.join(dir, "articles")), { code: "ENOENT" });
  folder.write = true;
  await run({ action: "write_file", path: `${piece}/brief.md`, content: "brief" });
  await run({ action: "write_file", path: `${piece}/notes.md`, content: "notes" });
  assert.equal(await readFile(path.join(dir, piece, "brief.md"), "utf8"), "brief");
  assert.equal(await readFile(path.join(dir, piece, "notes.md"), "utf8"), "notes");
  await writeFile(path.join(dir, "taken"), "a file");
  await assert.rejects(run({ action: "write_file", path: "taken/inside.md", content: "x" }), /taken is a file, not a folder/);
  // Windows answers ENOENT, not ENOTDIR, for a path through a file: the same refusal, not a missing-file error.
  const realLstat = fs.lstat;
  fs.lstat = async (target, ...rest) => {
    if (String(target).endsWith(path.join("taken", "inside.md"))) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    return realLstat(target, ...rest);
  };
  try { await assert.rejects(run({ action: "write_file", path: "taken/inside.md", content: "x" }), /taken is a file, not a folder/); }
  finally { fs.lstat = realLstat; }
  await assert.rejects(run({ action: "write_file", path: ".git/hooks/pre-commit", content: "x" }), /inside \.git/);
  await assert.rejects(stat(path.join(dir, ".git")), { code: "ENOENT" });
  await mkdir(path.join(dir, "vault"));
  grant.protectedPaths = [path.join(dir, "vault")];
  await assert.rejects(run({ action: "write_file", path: "vault/deep/planted.json", content: "{}" }), /Desktop credentials|sharing settings/);
  await assert.rejects(stat(path.join(dir, "vault", "deep")), { code: "ENOENT" });
  if (process.platform !== "win32") {
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), "omb-shared-outside-")));
    t.after(() => rm(outside, { recursive: true, force: true }));
    await symlink(outside, path.join(dir, "linked"));
    await assert.rejects(run({ action: "write_file", path: "linked/deep/planted.md", content: "x" }), /Symbolic links/);
    await assert.rejects(stat(path.join(outside, "deep")), { code: "ENOENT" });
  }
});

test("folder boundary rejects traversal, links, oversized files and unknown folder IDs", async t => {
  const { dir, run } = await fixture(t);
  for (const unsafe of ["../escape", "/etc/passwd", "nested/../../escape", "C:\\secret", "note.txt\0"]) {
    await assert.rejects(run({ action: "read_file", path: unsafe }), /relative path/);
  }
  await writeFile(path.join(dir, "note.txt"), "fixture");
  await link(path.join(dir, "note.txt"), path.join(dir, "hard.txt"));
  await assert.rejects(run({ action: "read_file", path: "hard.txt" }), /single-link/);
  if (process.platform !== "win32") {
    await symlink(dir, path.join(dir, "linked"));
    await assert.rejects(run({ action: "read_file", path: "linked/note.txt" }), /Symbolic links/);
  }
  await writeFile(path.join(dir, "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1));
  await assert.rejects(run({ action: "read_file", path: "large.txt", encoding: "base64" }), /2 MiB/);
  await assert.rejects(run({ action: "list_files", folder_id: randomUUID() }), /not been shared/);
  await assert.rejects(validateSharedFolders([{ id: randomUUID(), path: path.parse(homedir()).root, write: false }]), /specific folders/);
});

test("a file up to 2 MiB is read whole, as base64 under the server's 4 MB body, while a write stays at 256 KiB", async t => {
  const { dir, folder, run } = await fixture(t);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
  await writeFile(path.join(dir, "photo.bin"), bytes);
  const read = await run({ action: "read_file", path: "photo.bin", encoding: "base64" });
  assert.deepEqual(Buffer.from(payload(read).content, "base64"), bytes, "the whole 2 MiB file arrives");
  const body = JSON.stringify({ jobId: randomUUID(), result: read });
  assert.ok(Buffer.byteLength(body) < 4_000_000, `the result body is ${Buffer.byteLength(body)} bytes, over the server's 4,000,000`);
  await writeFile(path.join(dir, "notes.txt"), "a".repeat(300 * 1024));
  assert.equal(payload(await run({ action: "read_file", path: "notes.txt" })).bytes, 300 * 1024, "a text file over 256 KiB reads too");
  folder.write = true;
  await assert.rejects(run({ action: "write_file", path: "big.txt", content: "b".repeat(256 * 1024 + 1) }), /limited to 256 KiB/);
  await run({ action: "write_file", path: "fits.txt", content: "b".repeat(256 * 1024) });
  assert.equal((await stat(path.join(dir, "fits.txt"))).size, 256 * 1024);
});

test("text that escapes past the server's body limit is refused with the way to read it, never sent to fail there", async t => {
  const { dir, run } = await fixture(t);
  // Each quote is escaped twice on the way: one byte becomes four.
  await writeFile(path.join(dir, "quotes.json"), "\"".repeat(1024 * 1024 + 1024));
  await assert.rejects(run({ action: "read_file", path: "quotes.json" }), /Read it with encoding base64/);
  const asBase64 = await run({ action: "read_file", path: "quotes.json", encoding: "base64" });
  assert.equal(payload(asBase64).bytes, 1024 * 1024 + 1024);
});

test("no folder grant reaches a browser's saved passwords, the Windows credential vault and its keys, startup programs or ~/.cua", async t => {
  const { personalSecretPaths } = await import("./shared-computer-access.mjs");
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "omb-secrets-home-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const secret = (relative) => path.join(home, ...relative.split("/"));
  const windows = [
    "AppData/Local/Google/Chrome/User Data", "AppData/Local/Microsoft/Edge/User Data", "AppData/Local/BraveSoftware/Brave-Browser/User Data",
    "AppData/Roaming/Mozilla", "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Protect",
    "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup", ".cua",
  ];
  const listed = new Set(personalSecretPaths(home));
  assert.deepEqual(windows.filter((relative) => !listed.has(secret(relative))), [], "every one of them is protected");
  // Through the real boundary: AppData lent as a folder still hides each one.
  for (const relative of windows) await mkdir(secret(relative), { recursive: true });
  await writeFile(path.join(secret("AppData/Roaming/Microsoft/Protect"), "master-key"), "dpapi");
  await writeFile(path.join(secret(".cua"), "token"), "cua");
  const appData = { id: randomUUID(), name: "AppData", path: secret("AppData"), write: false };
  const grant = { enabled: true, folders: [appData], terminal: false, computer: false, protectedPaths: personalSecretPaths(home) };
  const run = (operation) => executeSharedOperation(grant, { folder_id: appData.id, ...operation }, new AbortController().signal);
  await assert.rejects(run({ action: "read_file", path: "Roaming/Microsoft/Protect/master-key" }), /Desktop credentials/);
  await assert.rejects(run({ action: "list_files", path: "Local/Google/Chrome/User Data" }), /Desktop credentials/);
  const lentHome = { id: randomUUID(), name: "cua", path: secret(".cua"), write: false };
  await assert.rejects(executeSharedOperation({ ...grant, folders: [lentHome] }, { folder_id: lentHome.id, action: "read_file", path: "token" }, new AbortController().signal), /Desktop credentials/);
});

test("terminal and computer control are separately off, and revocation fails closed", async t => {
  const { grant, run } = await fixture(t);
  await assert.rejects(run({ action: "run_command", command: "echo no" }), /Terminal access/);
  await assert.rejects(run({ action: "computer_tools" }), /Computer control/);
  grant.enabled = false;
  await assert.rejects(run({ action: "list_files" }), /sharing is off/);
});

test("a broad selected parent cannot expose the desktop's own credentials or grants", async t => {
  const { dir, grant, run } = await fixture(t);
  await writeFile(path.join(dir, "credentials.json"), "private");
  grant.protectedPaths = [dir];
  await assert.rejects(run({ action: "read_file", path: "credentials.json" }), /Desktop credentials/);
  grant.folders[0].write = true;
  await assert.rejects(run({ action: "write_file", path: "grant.json", content: "{}" }), /sharing settings/);
});

test("explicit terminal grant executes a harmless command and cancellation stops its process", async t => {
  const { dir } = await fixture(t);
  const result = payload(await sharedCommand("echo fixture-terminal", dir, new AbortController().signal));
  assert.equal(result.exitCode, 0); assert.match(result.output, /fixture-terminal/);
  // Stopped once it runs: on Windows a stop while PowerShell is still creating its inner shell can miss that shell,
  // which taskkill /T cannot see yet, and it would keep this folder busy for its 20 seconds.
  const started = path.join(dir, "started");
  const stop = new AbortController();
  const command = process.platform === "win32"
    ? `[IO.File]::WriteAllText('${started.replaceAll("'", "''")}', 'x'); Start-Sleep -Seconds 20`
    : `echo x > '${started}'; sleep 20`;
  const pending = sharedCommand(command, dir, stop.signal);
  pending.catch(() => {});
  const startedBy = Date.now() + 15_000;
  while (!(await readFile(started, "utf8").catch(() => "")) && Date.now() < startedBy) await delay(50);
  stop.abort();
  await assert.rejects(pending, /revoked|turn ended/);
});

test("a command runs up to the time the call asks for, and a time out of range is refused", async t => {
  const { dir, grant, folder } = await fixture(t);
  grant.terminal = true;
  const run = operation => executeSharedOperation(grant, { folder_id: folder.id, action: "run_command", ...operation }, new AbortController().signal);
  const command = process.platform === "win32" ? "Start-Sleep -Seconds 5" : "sleep 5";
  const started = Date.now();
  assert.match(payload(await run({ command, timeout_seconds: 1 })).stopped, /1-second limit/);
  assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms`);
  for (const timeout_seconds of [0, 901, 1.5, "60"]) {
    await assert.rejects(run({ command: "echo no", timeout_seconds }), /from 1 to 900/);
  }
  assert.equal(payload(await run({ command: "echo fixture-default" })).exitCode, 0);
  assert.equal(payload(await run({ command: "echo fixture-long", timeout_seconds: 900 })).exitCode, 0);
  void dir;
});

test("a command stopped at its time limit returns what it printed and says it was stopped", async t => {
  const { grant, folder } = await fixture(t);
  grant.terminal = true;
  const command = process.platform === "win32"
    ? "Write-Output first-line; [Console]::Error.WriteLine('second-line'); Start-Sleep -Seconds 20"
    : "echo first-line; echo second-line >&2; sleep 20";
  const stopped = await executeSharedOperation(grant, { folder_id: folder.id, action: "run_command", command, timeout_seconds: 2 }, new AbortController().signal);
  assert.equal(stopped.isError, true);
  const result = payload(stopped);
  assert.equal(result.exitCode, null);
  assert.match(result.output, /first-line[\s\S]*second-line/);
  assert.match(result.stopped, /Stopped at its 2-second limit/);
});

test("a command stopped for too much output returns the output it kept", { skip: process.platform === "win32" }, async t => {
  const { grant, folder } = await fixture(t);
  grant.terminal = true;
  const stopped = await executeSharedOperation(grant, { folder_id: folder.id, action: "run_command", command: "echo first-line; head -c 300000 /dev/zero | tr '\\0' a; sleep 20", timeout_seconds: 30 }, new AbortController().signal);
  assert.equal(stopped.isError, true);
  const result = payload(stopped);
  assert.match(result.output, /^first-line/);
  assert.match(result.stopped, /Stopped after 256 KB of output/);
});

/** A command that starts a process which outlives it, outside its process tree, holding its output; and that process's pid. */
async function backgroundHolder(dir, then) {
  const script = path.join(dir, "holder.mjs");
  const pidFile = path.join(dir, "holder.pid");
  // Started outside the fixture's folder: Windows will not delete a folder a live process works in.
  await writeFile(script, `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: ${JSON.stringify(tmpdir())}, detached: true, stdio: "inherit" });
writeFileSync(${JSON.stringify(pidFile)}, String(held.pid)); held.unref();`);
  const command = process.platform === "win32"
    ? `& "${process.execPath}" "${script}"; ${then.win32}`
    : `"${process.execPath}" "${script}" && ${then.posix}`;
  const holderPid = async () => Number((await readFile(pidFile, "utf8").catch(() => "")).trim()) || null;
  return { command, holderPid, release: async () => { const pid = await holderPid(); if (pid) try { process.kill(pid); } catch {} } };
}

test("a command's result comes back when it ends, though a process it left running still holds its output", { timeout: 20_000 }, async t => {
  const { dir } = await fixture(t);
  const holder = await backgroundHolder(dir, { win32: "Write-Output fixture-done", posix: "echo fixture-done" });
  try {
    const started = Date.now();
    const result = payload(await sharedCommand(holder.command, dir, new AbortController().signal));
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /fixture-done/);
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
    assert.ok(await holder.holderPid(), "the background process started");
  } finally { await holder.release(); }
});

test("a stopped command ends promptly, though a process it left running still holds its output", { timeout: 20_000 }, async t => {
  const { dir } = await fixture(t);
  const holder = await backgroundHolder(dir, { win32: "Start-Sleep -Seconds 20", posix: "sleep 20" });
  const stop = new AbortController();
  const pending = sharedCommand(holder.command, dir, stop.signal);
  pending.catch(() => {});
  try {
    const startedBy = Date.now() + 15_000;
    while (!(await holder.holderPid()) && Date.now() < startedBy) await delay(50);
    assert.ok(await holder.holderPid(), "the background process started");
    const stopped = Date.now();
    stop.abort();
    await assert.rejects(pending, /revoked|turn ended/);
    assert.ok(Date.now() - stopped < 8_000, `took ${Date.now() - stopped} ms after the stop`);
  } finally { stop.abort(); await holder.release(); }
});

test("Windows terminal preserves command syntax, pipeline output and exit status", { skip: process.platform !== "win32" }, async t => {
  const { dir } = await fixture(t);
  const run = async command => payload(await sharedCommand(command, dir, new AbortController().signal));
  const quoted = await run('param([string]$value = "fixture \'quoted\'"); Write-Output $value');
  assert.equal(quoted.exitCode, 0); assert.match(quoted.output, /fixture 'quoted'/);
  const verbatim = [String.raw`say \"hi\"`, String.raw`\\"`, "C:\\fixture\\"];
  const echoed = await run(`Write-Output '${verbatim[0]}' '${verbatim[1]}' ${verbatim[2]}`);
  assert.deepEqual(echoed, { exitCode: 0, output: verbatim.map(line => `${line}\r\n`).join("") });
  assert.deepEqual(await run(`'"  two  spaces'`), { exitCode: 0, output: '"  two  spaces\r\n' });
  const declared = await run("using namespace System.Text; [StringBuilder]::new('fixture-using').ToString()");
  assert.equal(declared.exitCode, 0); assert.match(declared.output, /fixture-using/);
  const pipeline = await run("@('alpha', 'beta') | ForEach-Object { $_.ToUpper() }");
  assert.equal(pipeline.exitCode, 0); assert.match(pipeline.output, /ALPHA\s+BETA/);
  const unicode = await run('Write-Output ([int][char]("fixture’s")[7])');
  assert.equal(unicode.exitCode, 0); assert.match(unicode.output, /8217/);
  assert.equal((await run("exit 7")).exitCode, 7);
  assert.equal((await run("cmd.exe /c exit 7")).exitCode, 1);
  assert.equal((await run("Write-Error 'fixture-nonterminating'")).exitCode, 1);
  assert.equal((await run("Write-Error 'fixture-recovered'; 'after'")).exitCode, 0);
  const blocks = await run("begin { 'fixture-begin' } end { 'fixture-end' }");
  assert.equal(blocks.exitCode, 0); assert.match(blocks.output, /fixture-begin\s+fixture-end/);
  const returned = await run("return 'fixture-return'; throw 'must-not-run'");
  assert.equal(returned.exitCode, 0); assert.match(returned.output, /fixture-return/);
  const paths = await run("[Console]::WriteLine($env:PSModulePath)");
  assert.equal(paths.exitCode, 0);
  const modulePaths = paths.output.trim().toLowerCase();
  assert.ok(modulePaths.startsWith(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules").toLowerCase()), "built-in modules must be first");
  assert.ok(modulePaths.includes(path.join(process.env.ProgramFiles, "WindowsPowerShell", "Modules").toLowerCase()), "installed modules must remain available");
  const failed = await run("throw 'fixture-command-failed'");
  assert.notEqual(failed.exitCode, 0); assert.match(failed.output, /fixture-command-failed/);
});

test("Windows terminal returns an error as text and keeps progress out of the output", { skip: process.platform !== "win32" }, async t => {
  const { dir } = await fixture(t);
  const run = async command => payload(await sharedCommand(command, dir, new AbortController().signal));
  const failed = await run("Get-Item 'C:\\fixture-오류'");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.output, /^Get-Item : .*C:\\fixture-오류/);
  const saved = await run("Write-Progress -Activity 'Writing web request' -Status 'Number of bytes written: 10000'; 'fixture-saved'");
  assert.deepEqual(saved, { exitCode: 0, output: "fixture-saved\r\n" });
});

test("Windows terminal receives Windows system folders and preserves UTF-8 output without leaking credentials", { skip: process.platform !== "win32" }, async t => {
  const { dir } = await fixture(t);
  for (const [key, value] of [
    ["LOCALAPPDATA", "C:\\Users\\fixture\\AppData\\Local"],
    ["APPDATA", "C:\\Users\\fixture\\AppData\\Roaming"],
    ["OPENAI_API_KEY", "sk-not-for-the-terminal"],
  ]) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const run = async command => payload(await sharedCommand(command, dir, new AbortController().signal));
  const envOut = await run('Write-Output "ENV=$env:LOCALAPPDATA|$env:APPDATA|$env:ProgramData|$env:SystemDrive|$env:windir|$env:ComSpec|$env:PYTHONUTF8|$env:PYTHONIOENCODING|$env:OPENAI_API_KEY"');
  assert.equal(envOut.exitCode, 0);
  const expectedEnv = `ENV=C:\\Users\\fixture\\AppData\\Local|C:\\Users\\fixture\\AppData\\Roaming|${process.env.ProgramData ?? ""}|${process.env.SystemDrive ?? ""}|${process.env.windir ?? ""}|${process.env.ComSpec ?? ""}||utf-8|`;
  const envLine = envOut.output.split(/\r?\n/).find(line => line.startsWith("ENV="));
  assert.equal(envLine, expectedEnv);
  assert.ok(!envOut.output.includes("sk-not-for-the-terminal"));

  const utf8Out = await run('Write-Output "한국어 테스트 🚀"; [Console]::Error.WriteLine("오류"); exit 7');
  assert.equal(utf8Out.exitCode, 7);
  assert.match(utf8Out.output, /한국어 테스트 🚀/);
  assert.match(utf8Out.output, /오류/);

  const cmdOut = await run("cmd.exe /c echo 한국어");
  assert.equal(cmdOut.exitCode, 0);
  assert.match(cmdOut.output, /한국어/);

  const pyOut = await run('if (Get-Command python -ErrorAction SilentlyContinue) { python -c "import sys; sys.exit(0)" 2>$null; if ($LASTEXITCODE -eq 0) { python -c "print(\'한국어 \' + chr(0x1f680))" } else { Write-Output "PYTHON_SKIP" } } else { Write-Output "PYTHON_SKIP" }');
  assert.equal(pyOut.exitCode, 0);
  if (!pyOut.output.includes("PYTHON_SKIP")) assert.match(pyOut.output, /한국어 🚀/);
});

test("Windows terminal cancellation stops the running inner shell", { skip: process.platform !== "win32", timeout: 35_000 }, async t => {
  const { dir } = await fixture(t);
  const marker = path.join(dir, "inner-shell.pid");
  const stop = new AbortController();
  const pending = sharedCommand(`[IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', [string]$PID); [Threading.Thread]::Sleep(20000)`, dir, stop.signal);
  // Attach a handler while waiting for the marker, before asserting rejection.
  pending.catch(() => {});
  let innerPid;
  const alive = () => {
    try { process.kill(innerPid, 0); return true; }
    catch (error) { if (error.code === "ESRCH") return false; throw error; }
  };
  try {
    const startedBy = Date.now() + 15_000;
    while (Date.now() < startedBy) {
      try { innerPid = Number((await readFile(marker, "utf8")).trim()); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (Number.isInteger(innerPid) && innerPid > 0) break;
      await delay(50);
    }
    assert.ok(Number.isInteger(innerPid) && innerPid > 0, "inner shell must write its PID before cancellation");
    assert.equal(alive(), true, "inner shell must still be running");
    const stoppedBy = Date.now() + 5000;
    stop.abort();
    await Promise.race([
      assert.rejects(pending, /revoked|turn ended/),
      delay(5000, undefined, { ref: false }).then(() => assert.fail("cancellation must reject promptly")),
    ]);
    while (alive() && Date.now() < stoppedBy) await delay(50);
    assert.equal(alive(), false, "cancellation must terminate the inner shell, not just its wrapper");
  } finally {
    stop.abort();
    // If the assertion fails, clean up only the PID written by this fixture.
    if (Number.isInteger(innerPid) && innerPid > 0 && alive()) process.kill(innerPid);
    await pending.catch(() => {});
  }
});

test("Windows screen dimensions remain in physical pixels when the driver omits the tool", async t => {
  const { dir } = await fixture(t);
  const script = path.join(dir, "display.mjs");
  await writeFile(script, `import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", line => {
  const {id, method} = JSON.parse(line);
  if (!id) return;
  const result = method === "tools/list" ? { tools: [{ name: "list_apps" }] } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`);
  const cua = createSharedCua({ mcpCommand: process.execPath, mcpArgs: [script] }, {
    platform: "win32", display: async () => ({ size: { width: 1280, height: 720 }, scaleFactor: 1.5 }),
  });
  t.after(() => cua.close());
  const signal = new AbortController().signal;
  const listing = payload(await cua.call({ action: "computer_tools" }, signal));
  assert.deepEqual(listing.tools.map(tool => tool.name), ["list_apps", "get_screen_size"]);
  const call = { action: "computer_call", tool_name: "get_screen_size" };
  const result = await cua.call(call, signal);
  assert.deepEqual(result.structuredContent, { width: 1920, height: 1080, scale_factor: 1.5 });
  assert.match(result.content[0].text, /1920x1080 pixels/);
  await assert.rejects(cua.call({ ...call, arguments: { extra: true } }, signal), /not allowed/);
});

test("official-style MCP transport preserves session state and image content; it closes on revoke", async t => {
  const { dir } = await fixture(t);
  const script = path.join(dir, "cua-fixture.mjs");
  await writeFile(script, `import readline from 'node:readline'; let count=0;
readline.createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(!m.id)return;
const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'get_window_state'}]}:{content:[{type:'text',text:String(++count)},{type:'image',data:'aGVsbG8=',mimeType:'image/png'}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); });`);
  const cua = createSharedCua({ mcpCommand: process.execPath, mcpArgs: [script] });
  t.after(() => cua.close());
  const signal = new AbortController().signal;
  assert.equal(payload(await cua.call({ action: "computer_tools" }, signal)).tools[0].name, "get_window_state");
  assert.equal((await cua.call({ action: "computer_call", tool_name: "get_window_state" }, signal)).content[0].text, "1");
  const next = await cua.call({ action: "computer_call", tool_name: "get_window_state" }, signal);
  assert.equal(next.content[0].text, "2"); assert.equal(next.content[1].type, "image");
  cua.close();
  await assert.rejects(cua.call({ action: "computer_tools" }, signal), /disconnected/);
});

test("the lent screen's driver gets Windows' own folders, and never this app's keys", async t => {
  const { dir } = await fixture(t);
  const script = path.join(dir, "cua-env-fixture.mjs");
  await writeFile(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(!m.id)return;
const env={ LOCALAPPDATA: process.env.LOCALAPPDATA ?? null, APPDATA: process.env.APPDATA ?? null, OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null };
const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'list_apps'}]}:{content:[{type:'text',text:JSON.stringify(env)}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); });`);
  for (const [key, value] of [["LOCALAPPDATA", "C:\\Users\\you\\AppData\\Local"], ["APPDATA", "C:\\Users\\you\\AppData\\Roaming"], ["OPENAI_API_KEY", "sk-not-for-the-driver"]]) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const cua = createSharedCua({ mcpCommand: process.execPath, mcpArgs: [script] });
  t.after(() => cua.close());
  const seen = JSON.parse((await cua.call({ action: "computer_call", tool_name: "list_apps" }, new AbortController().signal)).content[0].text);
  assert.deepEqual(seen, { LOCALAPPDATA: "C:\\Users\\you\\AppData\\Local", APPDATA: "C:\\Users\\you\\AppData\\Roaming", OPENAI_API_KEY: null });
});

test("a lent Windows screen types foreground text one character at a time on a driver that sends it in one burst", async t => {
  const { dir } = await fixture(t);
  const script = path.join(dir, "cua-windows-fixture.mjs");
  // Notepad behind cua-driver 0.28.2: of one SendInput burst only the first character lands, the rest repeat the last.
  await writeFile(script, `import readline from 'node:readline'; let front = 7, document = ''; const calls = [];
const hex = value => '0x' + value.toString(16);
const answer = (name, args) => { calls.push(name);
  if (name === 'bring_to_front') { const previous = front; front = args.window_id; return { content: [], structuredContent: { previous_fg_hwnd: hex(previous), target_hwnd: hex(front) } }; }
  if (name === 'list_windows') return { content: [], structuredContent: { windows: [{ window_id: 7, pid: 70 }, { window_id: 9, pid: 90 }] } };
  if (name === 'type_text') { const text = args.text; document += text.length < 2 ? text : text[0] + text.at(-1).repeat(text.length - 1); return { content: [{ type: 'text', text: 'typed' }], structuredContent: { effect: 'unverifiable', route: 'global_input' } }; }
  return { content: [{ type: 'text', text: JSON.stringify({ document, calls, front }) }] }; };
readline.createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(!m.id)return;
const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'cua-driver',version:'0.28.2'}}:answer(m.params.name, m.params.arguments);
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); });`);
  const signal = new AbortController().signal;
  const typing = { action: "computer_call", tool_name: "type_text", arguments: { pid: 90, window_id: 9, delivery_mode: "foreground", text: "Notiz, 28.10" } };
  const state = async cua => JSON.parse((await cua.call({ action: "computer_call", tool_name: "get_screen_size" }, signal)).content[0].text);
  for (const platform of ["win32", "darwin"]) {
    const cua = createSharedCua({ mcpCommand: process.execPath, mcpArgs: [script] }, { platform });
    t.after(() => cua.close());
    const typed = await cua.call(typing, signal);
    const after = await state(cua);
    if (platform === "win32") {
      assert.equal(after.document, "Notiz, 28.10");
      assert.equal(typed.content[0].text, "✅ Typed 12 char(s) on pid 90 via SendInput (delivery_mode:foreground), one character at a time.");
      assert.deepEqual(after.calls, [..."Notiz, 28.10"].flatMap(() => ["bring_to_front", "type_text"]).concat("list_windows", "bring_to_front", "get_screen_size"));
      assert.equal(after.front, 7);
    } else {
      assert.equal(after.document, "N00000000000");
      assert.deepEqual(after.calls, ["type_text", "get_screen_size"]);
    }
    cua.close();
  }
});

test("a protected directory spelled in another case is still refused", async t => {
  const { dir, folder, grant, run } = await fixture(t);
  if (!(await spellings(dir)).case) return t.skip("this filesystem is case-sensitive, so no case variant names the same directory");
  await mkdir(path.join(dir, "OpenMausBot"));
  await writeFile(path.join(dir, "OpenMausBot", "credentials.bin"), "credential blob");
  grant.protectedPaths = [path.join(dir, "OpenMausBot")];
  folder.write = true;
  await assert.rejects(run({ action: "read_file", path: "OpenMausBot/credentials.bin" }), /Desktop credentials/);
  await assert.rejects(run({ action: "read_file", path: "openmausbot/credentials.bin" }), /Desktop credentials/);
  await assert.rejects(run({ action: "read_file", path: "OPENMAUSBOT/credentials.bin" }), /Desktop credentials/);
  await assert.rejects(run({ action: "list_files", path: "openmausbot" }), /Desktop credentials/);
  await assert.rejects(run({ action: "write_file", path: "openmausbot/computer-sharing.json", content: "{}" }), /sharing settings/);
});

test("a protected directory spelled in another Unicode normalization is still refused", async t => {
  const { dir, folder, grant, run } = await fixture(t);
  if (!(await spellings(dir)).normalization) return t.skip("this filesystem keeps Unicode normalizations apart");
  const composed = "Caf\u00e9";
  const decomposed = "Cafe\u0301";
  await mkdir(path.join(dir, composed));
  await writeFile(path.join(dir, composed, "computer-sharing.json"), "{}");
  grant.protectedPaths = [path.join(dir, composed)];
  folder.write = true;
  await assert.rejects(run({ action: "read_file", path: `${composed}/computer-sharing.json` }), /sharing settings/);
  await assert.rejects(run({ action: "read_file", path: `${decomposed}/computer-sharing.json` }), /sharing settings/);
  await assert.rejects(run({ action: "list_files", path: decomposed }), /sharing settings/);
  await assert.rejects(run({ action: "write_file", path: `${decomposed}/planted.json`, content: "{}" }), /sharing settings/);
});

test("the picker refuses the home directory, anything above it, and volume roots", async () => {
  const refuse = candidate => assert.rejects(validateSharedFolders([{ id: randomUUID(), path: candidate, write: true }]), /specific folders/, candidate);
  const home = await realpath(homedir());
  const homes = [home];
  if (process.platform === "darwin") {
    const alias = path.join("/System/Volumes/Data", path.resolve(homedir()));
    try {
      const actual = await stat(home, { bigint: true });
      const alternate = await stat(alias, { bigint: true });
      if (actual.dev === alternate.dev && actual.ino === alternate.ino) homes.push(await realpath(alias));
    } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  }
  for (let candidate of homes) {
    for (;;) {
      await refuse(candidate);
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  // /home may be macOS autofs, a Linux home ancestor, or an ordinary folder; only an actual mount root is always refused.
  if (process.platform !== "win32") {
    for (const candidate of ["/home", "/System/Volumes/Data"]) {
      try {
        if ((await stat(candidate, { bigint: true })).dev !== (await stat(path.dirname(candidate), { bigint: true })).dev) await refuse(candidate);
      } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
    }
  }
});

test("the picker fails closed when the home boundary cannot be inspected", async t => {
  const { dir } = await fixture(t);
  const parent = path.join(dir, "Users");
  const home = path.join(parent, "person");
  await mkdir(home, { recursive: true });
  t.mock.method(os, "homedir", () => home);
  // These errors stand in for an unavailable mounted home or a permission failure.
  for (const method of ["realpath", "stat"]) {
    for (const inaccessible of [home, parent]) {
      if (method === "realpath" && inaccessible === parent) continue;
      const original = fs[method];
      const failing = t.mock.method(fs, method, async (candidate, ...options) => {
        if (candidate === inaccessible) throw Object.assign(new Error("fixture home boundary unavailable"), { code: "EACCES" });
        return original(candidate, ...options);
      });
      try {
        await assert.rejects(validateSharedFolders([{ id: randomUUID(), path: dir, write: true }]), /home boundary unavailable/);
      } finally { failing.mock.restore(); }
    }
  }
});

test("a specific nested folder is still shareable, readable and writable", async t => {
  const { dir } = await fixture(t);
  const nested = path.join(dir, "Projects", "notes");
  await mkdir(nested, { recursive: true });
  const [shared] = await validateSharedFolders([{ id: randomUUID(), path: nested, write: true }]);
  assert.equal(shared.path, await realpath(nested));
  const grant = { enabled: true, folders: [shared], terminal: false, computer: false, protectedPaths: [path.join(dir, "never-created"), path.join(dir, "Projects", "vault")] };
  const run = operation => executeSharedOperation(grant, { folder_id: shared.id, ...operation }, new AbortController().signal);
  await run({ action: "write_file", path: "todo.md", content: "ship it" });
  assert.equal(payload(await run({ action: "read_file", path: "todo.md" })).content, "ship it");
  assert.equal(payload(await run({ action: "list_files" })).entries[0].name, "todo.md");
  await mkdir(path.join(nested, "deeper"));
  await run({ action: "write_file", path: "deeper/todo.md", content: "still fine" });
  assert.equal(await readFile(path.join(nested, "deeper", "todo.md"), "utf8"), "still fine");
});

test("protected roots are rechecked after first creation and lookup failures deny access", async t => {
  const { dir, folder, grant, run } = await fixture(t);
  const protectedRoot = path.join(dir, "later-installed");
  grant.protectedPaths = [protectedRoot];
  folder.write = true;
  await run({ action: "write_file", path: "ordinary.txt", content: "allowed" });
  await mkdir(protectedRoot);
  await writeFile(path.join(protectedRoot, "credentials.json"), "fixture secret");
  await assert.rejects(run({ action: "read_file", path: "later-installed/credentials.json" }), /Desktop credentials/);
  await assert.rejects(run({ action: "write_file", path: "later-installed/new.json", content: "blocked" }), /sharing settings/);
  await assert.rejects(stat(path.join(protectedRoot, "new.json")), { code: "ENOENT" });
  const original = fs.stat;
  t.mock.method(fs, "stat", async (candidate, ...options) => {
    if (candidate === protectedRoot) throw Object.assign(new Error("fixture protected root unavailable"), { code: "EACCES" });
    return original(candidate, ...options);
  });
  await assert.rejects(run({ action: "read_file", path: "ordinary.txt" }), /protected root unavailable/);
});

test("filesystem identities keep all 64 bits instead of rounding distinct inode numbers together", async t => {
  const { dir, grant, run } = await fixture(t);
  const protectedRoot = path.join(dir, "private");
  const ordinary = path.join(dir, "ordinary.txt");
  await mkdir(protectedRoot);
  await writeFile(ordinary, "allowed");
  grant.protectedPaths = [protectedRoot];
  const original = fs.stat;
  t.mock.method(fs, "stat", async (candidate, ...options) => {
    const info = await original(candidate, ...options);
    const inode = candidate === protectedRoot ? 9007199254740992n : candidate === ordinary ? 9007199254740993n : undefined;
    if (inode !== undefined) info.ino = typeof info.ino === "bigint" ? inode : Number(inode);
    return info;
  });
  assert.equal(payload(await run({ action: "read_file", path: "ordinary.txt" })).content, "allowed");
});

test("with the whole home folder lent, keys, a browser profile and this app's data are still refused, while ordinary files read", async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "omb-lent-home-")));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let sharing;
  try {
    // A temporary home: isHomeFolder (and so the home opt-in) follows HOME, and nothing here touches the real one.
    process.env.HOME = home; process.env.USERPROFILE = home;
    const put = async (relative, content) => {
      const file = path.join(home, ...relative.split("/"));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    };
    const secrets = [".ssh/id_ed25519", "Library/Application Support/Google/Chrome/Default/Cookies", ".openmausbot/config.json"];
    for (const relative of secrets) await put(relative, `fixture ${relative}`);
    await put("Documents/plan.txt", "an ordinary file");
    const stub = stubWorkspace();
    stub.state.work.push(...secrets.map(relative => ({ action: "read_file", path: relative })),
      { action: "read_file", path: "Library/Application Support/OpenMausBot/computer-sharing.json" },
      { action: "read_file", path: "Documents/plan.txt" }, { action: "list_files" });
    // Wired as main wires it: the grants file under the app's own profile, and this app's data folder in protectedPaths.
    sharing = createComputerSharing({
      file: path.join(home, "Library", "Application Support", "OpenMausBot", "computer-sharing.json"), fetch: stub.fetchImpl, home,
      environments: () => [stub.env], enabled: async () => true, cuaConnection: async () => null, protectedPaths: [path.join(home, ".openmausbot")],
    });
    const info = await sharing.identity(stub.env);
    // Lent as the picker lends it after its warning: the home folder itself, read only even when edits are asked for.
    await sharing.save(stub.env, { folders: [{ id: randomUUID(), path: home, write: true, home: true }], terminal: false, computer: false }, info);
    const results = await stub.state.answered(secrets.length + 3);
    assert.deepEqual(stub.state.connected.folders.map(({ write }) => write), [false]);
    const refused = results.slice(0, secrets.length + 1);
    for (const [index, result] of refused.entries()) {
      assert.equal(result.isError, true, `${[...secrets, "the grants file"][index]} is refused`);
      assert.match(result.content[0].text, /Desktop credentials/);
    }
    assert.equal(results[secrets.length + 1].isError, undefined);
    assert.equal(payload(results[secrets.length + 1]).content, "an ordinary file");
    const listed = Object.fromEntries(payload(results[secrets.length + 2]).entries.map(({ name, type }) => [name, type]));
    assert.deepEqual([listed[".ssh"], listed[".openmausbot"], listed.Documents], ["protected", "protected", "directory"]);
  } finally {
    sharing?.close();
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(home, { recursive: true, force: true });
  }
});

test("the harness data directory is protected through a broad share", async t => {
  const { dir } = await fixture(t);
  const shared = path.join(dir, "share");
  const dataDir = path.join(shared, ".openmausbot");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "config.json"), JSON.stringify({ anthropicApiKey: "sk-fixture" }));
  const stub = stubWorkspace();
  stub.state.work.push({ action: "read_file", path: ".openmausbot/config.json" });
  const sharing = createComputerSharing({
    file: path.join(dir, "profile", "computer-sharing.json"), fetch: stub.fetchImpl,
    environments: () => [stub.env], enabled: async () => true, cuaConnection: async () => null, protectedPaths: [dataDir],
  });
  t.after(() => sharing.close());
  const info = await sharing.identity(stub.env);
  await sharing.save(stub.env, { folders: [{ id: randomUUID(), path: shared, write: true }], terminal: false, computer: false }, info);
  const result = await stub.state.delivered;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Desktop credentials/);
});

test("a harness data directory that does not exist yet still saves and connects", async t => {
  const { dir } = await fixture(t);
  const shared = path.join(dir, "share");
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "note.txt"), "ordinary file");
  const stub = stubWorkspace();
  stub.state.work.push({ action: "read_file", path: "note.txt" });
  const sharing = createComputerSharing({
    file: path.join(dir, "profile", "computer-sharing.json"), fetch: stub.fetchImpl,
    environments: () => [stub.env], enabled: async () => true, cuaConnection: async () => null, protectedPaths: [path.join(dir, "never-installed", ".openmausbot")],
  });
  t.after(() => sharing.close());
  const info = await sharing.identity(stub.env);
  assert.equal((await sharing.save(stub.env, { folders: [{ id: randomUUID(), path: shared, write: false }], terminal: false, computer: false }, info)).enabled, true);
  const result = await stub.state.delivered;
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text).content, "ordinary file");
  assert.equal(stub.state.connected.folders.length, 1);
});
