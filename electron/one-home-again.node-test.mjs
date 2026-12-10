import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createHomeAgain, EXPORT_MAX_MS, POLL_MS } from "./one-home-again.mjs";

const CLOUD = "https://omb-t-1.fly.dev";
const reply = (status, body = {}) => ({ ok: status < 400, status, body });
const BUSY = "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.";

/** My Cloud's export and this computer's upload, preview and restore, each counted; `restores` is what each restore
 * answers in turn. My Cloud makes its backup as a job (`jobs`: what each poll of it answers in turn, then ready) unless
 * `jobs` is null, as a Cloud from before export jobs; `manifest` is what its manifest answers. */
function world(restores, { jobs = [], manifest = reply(200, { automations: [{ key: "routine:r1", on: true }, { key: "webhook:w1", on: false }] }), download = () => new Response("the backup"), stalledMs } = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "omb-home-again-"));
  const w = { asked: 0, exports: 0, polls: 0, waited: [], calls: [], fetches: [], downloads: 0, uploads: 0, previews: 0, restored: [], tempRoot, clock: 0 };
  let polls = [];
  w.again = createHomeAgain({
    async exportGrant() { w.asked++; return { grant: { origin: CLOUD, code: `code-${w.asked}`, expiresAt: Date.now() + 300_000 } }; },
    async open() {
      return {
        async call(method, route, _body, options) {
          w.calls.push([method, route, options ?? null]);
          if (route === "/api/cloud-send/manifest") return manifest;
          if (method === "POST" && route === "/api/workspace-backup/export") { w.exports++; return reply(200, { id: `export-${w.exports}` }); }
          if (jobs && /^\/api\/workspace-backup\/export-jobs\/[\w-]+$/u.test(route)) {
            if (method === "POST") { w.exports++; polls = [...jobs]; return reply(202, { state: "running" }); }
            w.polls++;
            const next = polls.shift() ?? reply(200, { state: "ready", id: `export-${w.exports}`, filename: "OpenMausBot.ombbackup", expiresInMs: 3_600_000 });
            if (next instanceof Error) throw next;
            return next;
          }
          return reply(404, { error: "Unknown backup operation." });
        },
        async fetch(route, init) { w.downloads++; w.fetches.push([route, init]); return download(init); },
        async close() {},
      };
    },
    wait: async (ms) => { w.waited.push(ms); w.clock += ms; },
    now: () => w.clock,
    ...(stalledMs ? { stalledMs } : {}),
    local: {
      async upload() { w.uploads++; return reply(200, { id: `upload-${w.uploads}` }); },
      async json(method, route, body) {
        if (route === "/api/workspace-backup/preview") { w.previews++; return reply(200, { id: `staged-${w.previews}` }); }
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

test("a backup My Cloud is already making for something else fails the try: it is asked again later", async (t) => {
  const w = world([]);
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  const busy = reply(409, { error: "Another backup operation is in progress. Wait for it to finish." });
  w.again = createHomeAgain({
    exportGrant: async () => ({ grant: { origin: CLOUD, code: "code", expiresAt: Date.now() + 300_000 } }),
    open: async () => ({ call: async (method, route) => (route === "/api/cloud-send/manifest" ? reply(200, { automations: [] }) : busy), fetch: async () => assert.fail("nothing to download"), close: async () => {} }),
    local: { upload: async () => assert.fail("nothing to upload"), json: async () => assert.fail("nothing to restore") },
    tempRoot: w.tempRoot,
    wait: async () => {},
  });
  await assert.rejects(w.again.bring(), /Another backup operation is in progress/u);
});

test("a few polls My Cloud doesn't answer are asked again; many in a row fail the try", async (t) => {
  const lost = () => new Error("The operation was aborted due to timeout");
  const w = world([], { jobs: [lost(), lost(), RUNNING, lost()] });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  assert.deepEqual(await w.again.bring(), { restored: "staged-1", switches: { "routine:r1": true, "webhook:w1": false } });
  const gone = world([], { jobs: Array.from({ length: 10 }, lost) });
  t.after(() => rmSync(gone.tempRoot, { recursive: true, force: true }));
  await assert.rejects(gone.again.bring(), /aborted due to timeout/u);
  assert.equal(gone.downloads, 0);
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
  const w = world([], { manifest: reply(503, { error: "A workspace backup is in progress. Try again when it finishes." }) });
  t.after(() => rmSync(w.tempRoot, { recursive: true, force: true }));
  await assert.rejects(w.again.bring(), /A workspace backup is in progress/u);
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
