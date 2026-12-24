import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { uploadInParts } from "./backup-upload-parts.mjs";

const reply = (status, body = {}) => ({ ok: status < 400, status, body });

/** A file of `text`, and a server that holds what it is sent in turn (`answer` may say something else first). */
function fixture(t, text, answer = () => null) {
  const dir = mkdtempSync(join(tmpdir(), "omb-upload-parts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "backup.ombbackup");
  writeFileSync(file, text);
  const held = { text: "", routes: [] };
  const put = async (route, body) => {
    held.routes.push(route);
    const said = answer(route, body, held);
    if (said) return said;
    const query = new URL(route, "http://localhost").searchParams, offset = Number(query.get("offset")), total = Number(query.get("total"));
    if (offset !== held.text.length) return reply(409, { received: held.text.length, total, complete: false, error: "This part of the upload was not the next one." });
    held.text += body.toString();
    return reply(200, { received: held.text.length, total, complete: held.text.length === total });
  };
  return { file, held, put };
}

test("a backup goes to this computer's server in parts, each a request of its own, and answers as one upload", async (t) => {
  const text = "abcdefghij".repeat(10) + "xyz";
  const { file, held, put } = fixture(t, text);
  const said = await uploadInParts(file, text.length, put, { partBytes: 40, id: "11111111-1111-4111-8111-111111111111" });
  assert.deepEqual(said, { ok: true, status: 200, body: { id: "11111111-1111-4111-8111-111111111111" } });
  assert.equal(held.text, text);
  assert.deepEqual(held.routes, [0, 40, 80].map((offset) => `/api/workspace-backup/uploads/11111111-1111-4111-8111-111111111111?offset=${offset}&total=103`));
});

test("a part that arrived though its answer said otherwise is not sent twice: the upload goes on from where the server stands", async (t) => {
  const text = "abcdefghij".repeat(10);
  let lost = false;
  const { file, held, put } = fixture(t, text, (route, body, state) => {
    if (lost || !route.includes("offset=40&")) return null;
    lost = true;
    state.text += body.toString();
    return reply(409, { received: 40, total: text.length, complete: false });
  });
  const said = await uploadInParts(file, text.length, put, { partBytes: 40 });
  assert.equal(said.ok, true);
  assert.equal(held.text, text);
});

test("a refusal of a part is the upload's answer, and a server that never takes the next part is not asked for ever", async (t) => {
  const text = "abcdefghij".repeat(10);
  const refused = fixture(t, text, (route) => (route.includes("offset=40&") ? reply(413, { error: "Invalid backup upload." }) : null));
  assert.deepEqual(await uploadInParts(refused.file, text.length, refused.put, { partBytes: 40 }), reply(413, { error: "Invalid backup upload." }));
  const stuck = fixture(t, text, () => reply(409, { received: 0, total: text.length, complete: false }));
  const said = await uploadInParts(stuck.file, text.length, stuck.put, { partBytes: 40 });
  assert.deepEqual([said.ok, said.status], [false, 409]);
  assert.ok(stuck.held.routes.length <= 7, String(stuck.held.routes.length));
});

test("an upload that does not end whole is cancelled at the server, and one that does is not", async (t) => {
  const text = "abcdefghij".repeat(10), id = "22222222-2222-4222-8222-222222222222", dropped = [];
  const drop = async (route) => { dropped.push(route); throw new Error("the server is gone too"); };
  const whole = fixture(t, text);
  assert.equal((await uploadInParts(whole.file, text.length, whole.put, { partBytes: 40, id, drop })).ok, true);
  assert.deepEqual(dropped, []);
  const refused = fixture(t, text, (route) => (route.includes("offset=40&") ? reply(400, { error: "The disk ran out of room." }) : null));
  assert.equal((await uploadInParts(refused.file, text.length, refused.put, { partBytes: 40, id, drop })).status, 400);
  const lost = fixture(t, text, (route) => { if (route.includes("offset=40&")) throw new Error("no answer"); return null; });
  await assert.rejects(uploadInParts(lost.file, text.length, lost.put, { partBytes: 40, id, drop }), /no answer/u);
  assert.deepEqual(dropped, [`/api/workspace-backup/uploads/${id}`, `/api/workspace-backup/uploads/${id}`]);
});
