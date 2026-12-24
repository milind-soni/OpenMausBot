import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CLOUD_BUSY_MS, createHomeAgain, EXPORT_MAX_MS, KEPT_COPY_MS, newer, POLL_MS, rangeOf, RESUME_WAIT_MS, STAGED_MS, UNANSWERED_MS, UPLOAD_BUSY_MAX_MS, UPLOAD_BUSY_MS } from "./one-home-again.mjs";

const CLOUD = "https://omb-t-1.fly.dev";
const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const BUSY = "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.";

/** My Cloud's export and this computer's upload, preview and restore, each counted; `restores` is what each restore
 * answers in turn. My Cloud makes its backup as a job (`jobs`: what each poll of it answers in turn, then ready;
 * `starts`: what asks to start one answer before one starts, an Error for an answer lost on the way) unless `jobs` is
 * null, as a Cloud from before export jobs; `manifest` is what its manifest answers; `version` is this computer's server's. */
function world(restores, { jobs = [], starts = [], resumes = [], grants = null, manifest = reply(200, { appVersion: "0.1.201", automations: [{ key: "routine:r1", on: true }, { key: "webhook:w1", on: false }] }),
  download = () => new Response("the backup"), stalledMs, version = "0.1.201", uploads = [], previews = [], requireResumeForInterrupt = false } = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "omb-home-again-"));
  const w = {
    asked: 0, opened: 0, openSessions: new Set(), closedSessions: [], revokedSessions: new Set(),
    exports: 0, polls: 0, posts: [], resumeCalls: [], waited: [], calls: [], fetches: [], downloads: 0,
    uploads: 0, previews: 0, restored: [], cancelled: [], tempRoot, clock: 0,
  };
  let polls = [], job = null, jobOwner = null, lastPolled = null, waitingInterruptResume = false;
  const pending = [...starts];
  const pendingResumes = [...resumes];
  const pendingGrants = grants ? [...grants] : null;
  w.again = createHomeAgain({
    async exportGrant() {
      w.asked++;
      if (pendingGrants && pendingGrants.length > 0) return pendingGrants.shift();
      return { grant: { origin: CLOUD, code: `code-${w.asked}`, expiresAt: Date.now() + 300_000 } };
    },
    async open() {
      const sessionId = ++w.opened;
      w.openSessions.add(sessionId);
      const unauthorized = () => !w.openSessions.has(sessionId) || w.revokedSessions.has(sessionId);
      return {
        async call(method, route, body, options) {
          w.calls.push([method, route, options ?? null]);
          if (unauthorized()) return reply(401, { error: "Session expired." });
          if (route === "/api/cloud-send/manifest") return manifest;
          if (method === "POST" && route === "/api/workspace-backup/export") { w.exports++; return reply(200, { id: `export-${w.exports}` }); }
          if (jobs && method === "POST" && /^\/api\/workspace-backup\/export-jobs\/[\w-]+\/resume$/u.test(route)) {
            const targetJob = route.slice(0, -"/resume".length);
            if (targetJob !== job || jobOwner !== sessionId) return reply(404, { error: "This backup export is no longer available." });
            w.resumeCalls.push({ sessionId, route, password: body?.password ?? null, automatic: body?.automatic === true, afterStatus: lastPolled });
            const answer = pendingResumes.shift() ?? reply(202, { state: "running" });
            if (answer instanceof Error) throw answer;
            if (answer.ok) waitingInterruptResume = false;
            return answer;
          }
          if (jobs && /^\/api\/workspace-backup\/export-jobs\/[\w-]+$/u.test(route)) {
            if (method === "POST") {
              w.posts.push(route);
              if (route === job && jobOwner === sessionId) return reply(202, { state: "running" });
              const answer = pending.shift();
              if (answer && !(answer instanceof Error)) return answer;
              w.exports++; polls = [...jobs]; job = route; jobOwner = sessionId; lastPolled = null; waitingInterruptResume = false;
              if (answer instanceof Error) throw answer;
              return reply(202, { state: "running" });
            }
            if (route !== job || jobOwner !== sessionId) return reply(404, { error: "This backup export is no longer available." });
            w.polls++;
            if (requireResumeForInterrupt && waitingInterruptResume) return lastPolled;
            const next = polls.shift() ?? reply(200, { state: "ready", id: `export-${w.exports}`, filename: "OpenMausBot.ombbackup", expiresInMs: 3_600_000 });
            if (next instanceof Error) throw next;
            lastPolled = next;
            if (requireResumeForInterrupt && next.body?.state === "paused_needs_key" && next.body?.pauseReason === "interrupted") {
              waitingInterruptResume = true;
            }
            return next;
          }
          return reply(404, { error: "Unknown backup operation." });
        },
        async fetch(route, init) { w.downloads++; w.fetches.push([route, init]); return download(init); },
        async close() {
          if (w.openSessions.delete(sessionId)) w.closedSessions.push(sessionId);
        },
      };
    },
    wait: async (ms) => { w.waited.push(ms); w.clock += ms; },
    now: () => w.clock,
    ...(stalledMs ? { stalledMs } : {}),
    local: {
      async upload() { w.uploads++; return uploads.shift() ?? reply(200, { id: `upload-${w.uploads}` }); },
      async json(method, route, body) {
        if (route === "/.well-known/openmausbot/environment") return reply(200, { environmentId: "env-1", version });
        if (route === "/api/workspace-backup/preview") { w.previews++; return previews.shift() ?? reply(200, { id: `staged-${w.previews}` }); }
        if (method === "DELETE" && route.startsWith("/api/workspace-backup/uploads/")) { w.cancelled.push(route); return reply(200, {}); }
        if (route === "/api/workspace-backup/restore") { w.restored.push(body.id); return restores.shift() ?? reply(200, { restoreId: body.id }); }
        return reply(404);
      },
    },
    tempRoot,
  });
  return w;
}

test("a restore this computer refuses while its bots are busy waits seconds, not minutes, and then restores the backup it already took", async (t) => {
  const w = world([reply(409, { error: BUSY }), reply(409, { error: BUSY })]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const first = await w.again.bring();
  assert.ok("later" in first && first.later <= 15_000, `it tries again in seconds: ${JSON.stringify(first)}`);
  const second = await w.again.bring();
  assert.ok("later" in second && second.later <= 15_000, `still busy, still seconds: ${JSON.stringify(second)}`);
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.deepEqual(w.restored, ["staged-1", "staged-1", "staged-1"], "the same staged backup each time");
  assert.deepEqual([w.asked, w.exports, w.downloads, w.uploads, w.previews], [1, 1, 1, 1, 1], "My Cloud's backup is taken once");

  // A later come-home takes a new one.
  assert.deepEqual(await w.again.bring(), { restored: "staged-2", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.deepEqual([w.asked, w.downloads], [2, 2]);
});

test("a restore that fails otherwise still fails, and the next try takes My Cloud's backup again", async (t) => {
  const w = world([reply(404, { error: "This backup has expired or belongs to another session. Select the file again." })]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /This backup has expired/u);
  assert.deepEqual(await w.again.bring(), { restored: "staged-2", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.deepEqual([w.asked, w.downloads, w.restored], [2, 2, ["staged-1", "staged-2"]]);
});

const RUNNING = reply(200, { state: "running" });

test("My Cloud makes its backup as a job asked after until it is ready, never in one request that must answer in minutes", async (t) => {
  const w = world([], { jobs: [RUNNING, RUNNING, RUNNING] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(w.calls.some(([, route]) => route === "/api/workspace-backup/export"), false, "no export that answers only once it is made");
  assert.deepEqual([w.exports, w.polls, w.waited], [1, 4, [POLL_MS, POLL_MS, POLL_MS, POLL_MS]]);
  const [route, init] = w.fetches[0];
  assert.equal(route, "/api/workspace-backup/download/export-1");
  assert.ok(init.timeoutMs >= EXPORT_MAX_MS && init.signal instanceof AbortSignal, "the download is stopped only when it stops coming");
});

test("a backup My Cloud could not make fails the try with what My Cloud said", async (t) => {
  const w = world([], { jobs: [RUNNING, reply(200, { state: "failed", error: "There is not enough space on My Cloud." })] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /not enough space on My Cloud/u);
  assert.deepEqual([w.downloads, w.uploads], [0, 0]);
});

test("a My Cloud too busy to back itself up now is asked again in minutes, and nothing is taken meanwhile", async (t) => {
  const cases = [
    ["another backup under way", { starts: [reply(409, { error: "Another backup operation is in progress. Wait for it to finish." })] }],
    ["a turn under way", { jobs: [RUNNING, reply(200, { state: "failed", error: BUSY })] }],
    ["its workspace paused for another backup", { manifest: reply(503, { error: "A workspace backup is in progress. Try again when it finishes." }) }],
  ];
  for (const [name, options] of cases) {
    const w = world([], options);
    t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
    assert.deepEqual(await w.again.bring(), { later: CLOUD_BUSY_MS }, name);
    assert.deepEqual([w.downloads, w.uploads, w.restored], [0, 0, []], name);
  }
});

test("My Cloud may go unanswered for minutes while it makes its backup; only a long silence fails the try", async (t) => {
  const lost = () => new Error("The operation was aborted due to timeout");
  const flaky = Array.from({ length: 30 }, (_, at) => (at % 2 ? reply(502, { error: "Bad gateway" }) : lost()));
  const w = world([], { jobs: [...flaky, RUNNING, ...flaky] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(w.exports, 1);
  const gone = world([], { jobs: Array.from({ length: UNANSWERED_MS / POLL_MS + 5 }, lost) });
  t.after(() => rmSync(gone.tempRoot, { recursive: true, force: true }));
  await assert.rejects(gone.again.bring(), /aborted due to timeout/u);
  assert.equal(gone.downloads, 0);
  assert.ok(gone.clock >= UNANSWERED_MS, "after minutes of silence, not seconds");
});

test("a start whose answer is lost is asked again with the same job, which finds the backup already being made", async (t) => {
  const w = world([], { starts: [new Error("fetch failed")], jobs: [RUNNING] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(w.exports, 1, "one backup made");
  assert.equal(w.posts.length, 2);
  assert.equal(w.posts[0], w.posts[1], "the same job asked again");
});

test("a My Cloud on a newer version than this computer's server is not asked for a backup this computer could not restore", async (t) => {
  const w = world([], { version: "0.1.201", manifest: reply(200, { appVersion: "0.1.202", automations: [] }) });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /newer OpenMausBot \(0\.1\.202\)/u);
  assert.deepEqual([w.exports, w.downloads], [0, 0]);
  assert.deepEqual([newer("0.2.0", "0.1.999"), newer("0.1.201", "0.1.201"), newer("0.1.200", "0.1.201"), newer("dev", "0.1.201"), newer("0.1.202", undefined)], [true, false, false, false, false]);
});

test("a backup staged here long enough that this computer's server may have let it go is taken again, never restored stale", async (t) => {
  const w = world([]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await w.again.stage();
  w.clock += STAGED_MS - 1;
  await w.again.stage();
  assert.equal(w.exports, 1, "still staged");
  w.clock += 1;
  assert.deepEqual(await w.again.bring(), { restored: "staged-2", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.deepEqual([w.exports, w.restored], [2, ["staged-2"]]);
});

test("a backup that is still not made after hours fails the try", async (t) => {
  const w = world([], { jobs: Array.from({ length: EXPORT_MAX_MS / POLL_MS + 5 }, () => RUNNING) });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /took too long/u);
  assert.equal(w.downloads, 0);
});

test("a Cloud from before export jobs makes its backup in one request, given as long as it takes", async (t) => {
  const w = world([], { jobs: null });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  const sync = w.calls.find(([, route]) => route === "/api/workspace-backup/export");
  assert.equal(sync?.[2]?.timeoutMs, EXPORT_MAX_MS);
  assert.equal(w.downloads, 1);
});

test("a manifest My Cloud doesn't give fails the try, so no automation stays on at both places", async (t) => {
  const w = world([], { manifest: reply(500, { error: "The manifest could not be read." }) });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /The manifest could not be read/u);
  assert.deepEqual([w.exports, w.downloads, w.restored], [0, 0, []]);
  const unreadable = world([], { manifest: reply(200, null) });
  t.after(() => rmSync(unreadable.tempRoot, { recursive: true, force: true }));
  await assert.rejects(unreadable.again.bring(), /did not say which automations/u);
  assert.equal(unreadable.exports, 0);
});

test("a download that stops coming is given up, however long a download may take", async (t) => {
  // A body that sends one chunk and then nothing, until the request's signal ends it, as fetch's does.
  const download = (init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("the first part"));
      init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
    },
  }));
  const w = world([], { download, stalledMs: 20 });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /stopped downloading/u);
  assert.deepEqual([w.uploads, w.restored], [0, []]);
});

/** A download of `whole` that is cut once `cut` bytes of it are on this computer's disk (in the `.part` under `root`), and
 * afterwards answers what `rest` gives for a range; `asked` is each request's range and validator. */
function cutDownload(whole, cut, root, rest) {
  const asked = [];
  const saved = () => readdirSync(root()).filter((name) => name.endsWith(".part")).reduce((bytes, name) => bytes + statSync(join(root(), name)).size, 0);
  const download = (init) => {
    const range = init.headers?.range ?? null;
    asked.push([range, init.headers?.["if-range"] ?? null]);
    if (range) return rest(Number(/^bytes=(\d+)-$/u.exec(range)[1]));
    let sent = false;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (!sent) { sent = true; return controller.enqueue(new TextEncoder().encode(whole.slice(0, cut))); }
        while (saved() < cut) await new Promise((resolve) => setTimeout(resolve, 5));
        controller.error(new Error("the connection was cut"));
      },
    }), { headers: { "accept-ranges": "bytes", etag: '"v1"', "content-length": String(whole.length) } });
  };
  return { asked, download };
}

/** The rest of `whole` from `from`, as My Cloud answers a range; `said` is its `Content-Range` unless the true one. */
const restOf = (whole, from, said = `bytes ${from}-${whole.length - 1}/${whole.length}`, body = whole.slice(from)) =>
  new Response(body, { status: 206, headers: said === null ? {} : { "content-range": said } });

test("a download cut on the way goes on from where it stopped, when My Cloud sends ranges", async (t) => {
  const whole = "0123456789".repeat(20);
  let w;
  const { asked, download } = cutDownload(whole, 70, () => w.tempRoot, (from) => restOf(whole, from));
  w = world([], { download });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const kept = await w.again.keep(CLOUD);
  assert.ok("kept" in kept, JSON.stringify(kept));
  assert.equal(readFileSync(kept.kept, "utf8"), whole);
  assert.deepEqual(asked, [[null, null], ["bytes=70-", '"v1"']]);
  assert.deepEqual([w.exports, w.waited.at(-1)], [1, RESUME_WAIT_MS], "the same backup, not one made again");
});

test("a download that can't go on is given up: the whole file sent again, a refusal, or no byte more for as long as polls may go unanswered", async (t) => {
  const whole = "0123456789".repeat(20);
  for (const [name, rest, tries] of [
    ["the whole file again", () => new Response(whole), 2],
    ["a refusal", () => new Response("{}", { status: 404 }), 2],
    // A rest that is not, by My Cloud's own word, the same file from the byte asked for is never added to the copy.
    ["a rest that does not say where it starts", (from) => restOf(whole, from, null), 2],
    ["a rest from another byte", (from) => restOf(whole, from, `bytes ${from - 10}-${whole.length - 1}/${whole.length}`, whole.slice(from - 10)), 2],
    ["a rest of a file of another size", (from) => restOf(whole, from, `bytes ${from}-${whole.length + 9}/${whole.length + 10}`), 2],
    ["a rest longer than it said", (from) => restOf(whole, from, undefined, `${whole.slice(from)}more`), 2],
    ["nothing more", () => { throw new Error("no connection"); }, 2 + UNANSWERED_MS / RESUME_WAIT_MS],
  ]) {
    let w;
    const { asked, download } = cutDownload(whole, 70, () => w.tempRoot, rest);
    w = world([], { download });
    t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
    await assert.rejects(w.again.keep(CLOUD), name === "nothing more" ? /no connection/u : /could not be downloaded/u, name);
    assert.equal(asked.length, tries, name);
    assert.deepEqual(readdirSync(w.tempRoot), [], `${name}: no part left behind`);
  }
});

test("while another backup is being uploaded to this computer, the one already downloaded waits and is not taken again", async (t) => {
  const uploading = reply(409, { error: "Another backup is being uploaded here. Wait for it to finish, then try again." });
  const w = world([], { uploads: [uploading, uploading] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const brought = await w.again.bring();
  assert.ok("restored" in brought, JSON.stringify(brought));
  assert.deepEqual([w.exports, w.downloads, w.uploads, w.waited.slice(-2)], [1, 1, 3, [UPLOAD_BUSY_MS, UPLOAD_BUSY_MS]]);
  // Not for ever, and not for any other refusal.
  const never = world([], { uploads: Array.from({ length: 1000 }, () => uploading) });
  t.after(() => rmSync(never.tempRoot, { recursive: true, force: true }));
  await assert.rejects(never.again.bring(), /Another backup is being uploaded here/u);
  assert.equal(never.uploads, UPLOAD_BUSY_MAX_MS / UPLOAD_BUSY_MS + 1);
  const full = world([], { uploads: [reply(409, { error: "There are already four backup files in progress." })] });
  t.after(() => rmSync(full.tempRoot, { recursive: true, force: true }));
  await assert.rejects(full.again.bring(), /four backup files/u);
  assert.equal(full.uploads, 1);
});

test("an upload this computer could not open is cancelled at its server, which keeps nothing of it", async (t) => {
  const w = world([], { previews: [reply(400, { error: "The backup password is incorrect, or the backup file is damaged. Nothing was restored." })] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /damaged/u);
  assert.deepEqual(w.cancelled, ["/api/workspace-backup/uploads/upload-1"]);
  const opened = await w.again.bring();
  assert.ok("restored" in opened, JSON.stringify(opened));
  assert.equal(w.cancelled.length, 1);
});

test("a rest that ends early without saying so is asked for again, and the copy kept is as long as My Cloud said", async (t) => {
  const whole = "0123456789".repeat(20);
  let w, short = true;
  const { asked, download } = cutDownload(whole, 70, () => w.tempRoot, (from) => {
    if (!short) return restOf(whole, from);
    short = false;
    return restOf(whole, from, undefined, whole.slice(from, 150));
  });
  w = world([], { download });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const kept = await w.again.keep(CLOUD);
  assert.ok("kept" in kept, JSON.stringify(kept));
  assert.equal(readFileSync(kept.kept, "utf8"), whole);
  assert.deepEqual(asked.map(([range]) => range), [null, "bytes=70-", "bytes=150-"]);
});

test("reads where a range starts and how long its file is, and nothing from any other header", () => {
  assert.deepEqual(rangeOf("bytes 70-199/200"), { start: 70, size: 200 });
  for (const header of [null, undefined, "", "bytes */200", "bytes 70-199/*", "bytes 70-150/200", "bytes 199-70/200", "items 70-199/200", "bytes 70-199/200, 0-1/200"]) assert.equal(rangeOf(header), null, String(header));
});

test("a copy of My Cloud is kept as a backup file with its password beside it, never uploaded, restored or deleted here", async (t) => {
  const w = world([]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const kept = await w.again.keep(CLOUD);
  assert.ok("kept" in kept, JSON.stringify(kept));
  assert.ok(kept.kept.startsWith(join(w.tempRoot, "My Cloud omb-t-1.fly.dev ")) && kept.kept.endsWith(".ombbackup"), kept.kept);
  assert.equal(readFileSync(kept.kept, "utf8"), "the backup");
  const names = readdirSync(w.tempRoot).sort();
  assert.equal(names.length, 2, `the backup and its password, nothing half-written: ${names}`);
  const password = names.find((name) => name.endsWith(" password.txt"));
  assert.match(readFileSync(join(w.tempRoot, password), "utf8"), /^[\w-]{32}\n$/u);
  // Windows keeps no such bits: the folder's own access is what guards the file there.
  if (process.platform !== "win32") assert.equal(statSync(join(w.tempRoot, password)).mode & 0o777, 0o600);
  assert.deepEqual([w.uploads, w.previews, w.restored.length], [0, 0, 0]);
});

test("a copy of the same Cloud kept within the day is the copy: keep off and on again downloads nothing; a leftover part is removed", async (t) => {
  const w = world([]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  w.clock = Date.now();
  writeFileSync(join(w.tempRoot, "My Cloud omb-t-1.fly.dev 2026-01-01-00-00-00 abcdef.ombbackup.part"), "cut short");
  const first = await w.again.keep(CLOUD);
  assert.deepEqual(readdirSync(w.tempRoot).filter((name) => name.endsWith(".part")), [], "the part of a download cut short is gone");
  assert.deepEqual(await w.again.keep(CLOUD), first);
  assert.equal(w.downloads, 1, "one download");
  assert.equal(w.asked, 1, "My Cloud asked once");
  assert.ok("kept" in await w.again.keep("https://omb-t-2.fly.dev"), "another Cloud has a copy of its own");
  assert.equal(w.downloads, 2);
  w.clock += KEPT_COPY_MS;
  assert.notDeepEqual(await w.again.keep(CLOUD), first, "a day on, a new copy");
  assert.equal(w.downloads, 3);
});

test("a copy of My Cloud is never saved onto a disk without room for it: nothing is written, and how much is needed is said", async (t) => {
  const w = world([], { download: () => new Response("the backup", { headers: { "content-length": String(2 ** 52) } }) });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const short = await w.again.keep(CLOUD);
  assert.ok("short" in short, JSON.stringify(short));
  assert.ok(short.short.need > short.short.free);
  assert.deepEqual(readdirSync(w.tempRoot), [], "no part, no password left behind");
});

test("an interrupted export paused by a busy refusal retains its owning session and resumes the same job on retry", async (t) => {
  const w = world([], {
    jobs: [reply(200, { state: "paused_needs_key", pauseReason: "interrupted" })],
    resumes: [
      reply(409, { error: "Another backup operation is in progress. Wait for it to finish." }),
      reply(202, { state: "running" }),
    ],
    requireResumeForInterrupt: true,
  });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { later: CLOUD_BUSY_MS });
  assert.equal(w.openSessions.size, 1, "owning session stays open across busy retry");
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(w.opened, 1, "reuses the owning session instead of pairing a new one");
  assert.equal(w.exports, 1, "reuses the paused export instead of creating a new one");
  assert.equal(w.resumeCalls.length, 2);
  assert.equal(w.resumeCalls[0].sessionId, w.resumeCalls[1].sessionId, "same owning session");
  assert.equal(w.resumeCalls[0].route, w.resumeCalls[1].route, "resumes the same job");
  assert.equal(w.resumeCalls[0].password, w.resumeCalls[1].password, "reuses the same password");
  assert.equal(w.resumeCalls[0].automatic, true);
  assert.equal(w.openSessions.size, 0, "owning session closes once the export finishes");

  // Retained session closes on abandonment (deleted) and recovers cleanly if revoked while waiting.
  const abandoned = world([], {
    grants: [
      { grant: { origin: CLOUD, code: "c1", expiresAt: Date.now() + 300_000 } },
      { deleted: true },
    ],
    jobs: [reply(200, { state: "paused_needs_key", pauseReason: "interrupted" })],
    resumes: [reply(409, { error: "Another backup operation is in progress. Wait for it to finish." })],
  });
  t.after(() => rmSync(abandoned.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await abandoned.again.bring(), { later: CLOUD_BUSY_MS });
  assert.equal(abandoned.openSessions.size, 1);
  assert.deepEqual(await abandoned.again.bring(), { deleted: true });
  assert.equal(abandoned.openSessions.size, 0, "abandoned retained session is closed");

  const revoked = world([], {
    jobs: [reply(200, { state: "paused_needs_key", pauseReason: "interrupted" })],
    resumes: [
      reply(409, { error: "Another backup operation is in progress. Wait for it to finish." }),
      reply(202, { state: "running" }),
    ],
  });
  t.after(() => rmSync(revoked.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await revoked.again.bring(), { later: CLOUD_BUSY_MS });
  revoked.revokedSessions.add(1);
  assert.deepEqual(await revoked.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(revoked.opened, 2, "opens a fresh session when the retained session was revoked");
  assert.equal(revoked.openSessions.size, 0, "both revoked and replacement sessions are closed");
});

test("a user-paused My Cloud export is not resumed automatically (including race rejection), while an interruption pause is", async (t) => {
  const w = world([], {
    jobs: [
      reply(200, { state: "paused", pauseReason: "user" }),
      reply(200, { state: "paused_needs_key", pauseReason: "user" }),
      reply(200, { state: "paused_needs_key", pauseReason: "interrupted" }),
    ],
    resumes: [
      reply(409, { error: "This backup export was paused by the user.", code: "user-paused", pauseReason: "user" }),
      reply(202, { state: "running" }),
    ],
    requireResumeForInterrupt: true,
  });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  assert.equal(w.resumeCalls.length, 2, "only posts automatic resume on interruption pause, never on user pauses");
  for (const call of w.resumeCalls) {
    assert.equal(call.automatic, true);
    assert.deepEqual(call.afterStatus?.body, { state: "paused_needs_key", pauseReason: "interrupted" });
  }
  assert.equal(w.openSessions.size, 0);
});
