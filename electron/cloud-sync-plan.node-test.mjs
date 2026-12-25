import assert from "node:assert/strict";
import test from "node:test";
import { ASK_DELETES_AT, groupUploads, planOutputs, planShare } from "./cloud-sync-plan.mjs";
import { TOGETHER_BYTES, TOGETHER_FILES, TOGETHER_FILE_BYTES } from "./cloud-sync-rules.mjs";

const f = (sha256, size = 1, mtimeMs = 1) => ({ sha256, size, mtimeMs, file: `/pc/${sha256}` });
const map = (entries) => new Map(Object.entries(entries));

test("a shared folder: this computer's version always wins, and a bot's own files on My Cloud stay", () => {
  const plan = planShare({
    base: map({ "same.txt": f("a"), "edited.txt": f("b") }),
    pc: map({ "same.txt": f("a"), "edited.txt": f("b2", 2, 2), "new.txt": f("n"), "bot-edited.txt": f("p") }),
    cloud: map({ "same.txt": f("a"), "edited.txt": f("b"), "bot-edited.txt": f("bot"), "bot-only.txt": f("x") }),
  });
  assert.deepEqual(plan.uploads.map((upload) => [upload.path, upload.baseSha256]).sort(), [["bot-edited.txt", "bot"], ["edited.txt", "b"], ["new.txt", null]]);
  assert.deepEqual(plan.deletes, []);
  assert.equal(plan.ask, false);
});

test("a shared folder: only what the base proves was here is removed from My Cloud, never what can't be read or is kept", () => {
  const plan = planShare({
    base: map({ "gone.txt": f("g"), "busy.txt": f("u"), "link.txt": f("l"), "linked/inside.txt": f("i"), "also-gone-there.txt": f("z") }),
    pc: map({ "busy.txt": { unsettled: true }, "link.txt": { kept: true } }),
    cloud: map({ "gone.txt": f("g"), "busy.txt": f("u"), "link.txt": f("l"), "linked/inside.txt": f("i") }),
    keptDirs: ["linked"],
  });
  assert.deepEqual(plan.deletes.map((entry) => entry.path), ["gone.txt"]);
  assert.deepEqual(plan.forgets.map((entry) => entry.path), ["also-gone-there.txt"]);
  assert.deepEqual(plan.uploads, []);
});

test("a shared folder: many files gone at once, or all of it, waits for the person", () => {
  const base = new Map(Array.from({ length: 40 }, (_, n) => [`f${n}.txt`, f(`s${n}`)]));
  const cloud = new Map(base);
  const keep = (count) => new Map([...base].slice(count));
  assert.equal(planShare({ base, pc: keep(ASK_DELETES_AT - 1), cloud }).ask, false);
  assert.equal(planShare({ base, pc: keep(ASK_DELETES_AT), cloud }).ask, true);
  // Ten of a thousand is not a fifth: removed without asking.
  const big = new Map(Array.from({ length: 1000 }, (_, n) => [`f${n}.txt`, f(`s${n}`)]));
  assert.equal(planShare({ base: big, pc: new Map([...big].slice(10)), cloud: new Map(big) }).ask, false);
  // A single file, when it was the last one: asked.
  assert.equal(planShare({ base: map({ "only.txt": f("o") }), pc: new Map(), cloud: map({ "only.txt": f("o") }) }).ask, true);
});

test("a bot's work: new and changed files come down; nothing is ever deleted here", () => {
  const plan = planOutputs({
    base: map({ "kept.md": f("k"), "old.md": f("o"), "removed-here.md": f("r") }),
    pc: map({ "kept.md": f("k"), "old.md": f("o") }),
    cloud: map({ "kept.md": f("k"), "old.md": f("o2"), "new.md": f("n"), "removed-here.md": f("r") }),
  });
  assert.deepEqual(plan.downloads.map((entry) => [entry.path, Boolean(entry.replace), Boolean(entry.beside)]).sort(), [["new.md", false, false], ["old.md", true, false]]);
  assert.deepEqual(plan.records, []);
});

test("a bot's work: the person's edit here is kept, and My Cloud's newer version lands beside it once", () => {
  const edited = { sha256: "mine", size: 9, mtimeMs: 9 };
  const first = planOutputs({ base: map({ "draft.md": f("v1") }), pc: map({ "draft.md": edited }), cloud: map({ "draft.md": f("v2") }) });
  assert.deepEqual(first.downloads.map((entry) => [entry.path, entry.beside, entry.replace]), [["draft.md", true, null]]);
  // Once that version came (the base holds it), the edit is left alone until My Cloud changes again.
  const after = planOutputs({ base: map({ "draft.md": { sha256: "v2", size: 9, mtimeMs: 9 } }), pc: map({ "draft.md": edited }), cloud: map({ "draft.md": f("v2") }) });
  assert.deepEqual(after.downloads, []);
  // A file the person removed here comes back only with a newer version.
  assert.deepEqual(planOutputs({ base: map({ "x.md": f("x") }), pc: new Map(), cloud: map({ "x.md": f("x") }) }).downloads, []);
  assert.equal(planOutputs({ base: map({ "x.md": f("x") }), pc: new Map(), cloud: map({ "x.md": f("x2") }) }).downloads.length, 1);
});

test("uploads as requests: small files share one up to its bounds, in order; large files and what outgrows the room go alone", () => {
  const upload = (path, size) => ({ path, size });
  const shape = (uploads, room) => groupUploads(uploads, room).map((group) => [group.together, group.uploads.length]);
  const many = Array.from({ length: TOGETHER_FILES + 1 }, (_, n) => upload(`${n}`, 1));
  assert.deepEqual(shape(many, 1e9), [[true, TOGETHER_FILES], [true, 1]]);
  const quarters = Array.from({ length: 5 }, (_, n) => upload(`${n}`, TOGETHER_BYTES / 4));
  assert.deepEqual(shape(quarters, 1e9), [[true, 4], [true, 1]]);
  assert.deepEqual(shape([upload("small", 1), upload("large", TOGETHER_FILE_BYTES + 1)], 1e9), [[true, 1], [false, 1]]);
  assert.deepEqual(shape([upload("a", 1), upload("large", TOGETHER_FILE_BYTES + 1), upload("b", 1)], 1e9), [[true, 1], [false, 1], [true, 1]]);
  assert.deepEqual(shape([upload("a", 4), upload("b", 4), upload("c", 4)], 9), [[true, 2], [false, 1]]);
  assert.deepEqual(shape(many, 0), many.map(() => [false, 1]));
  assert.deepEqual(groupUploads(many, 1e9).flatMap((group) => group.uploads), many);
});

const sent = (sha256) => ({ sha256, since: 100, until: 200 });
const on = (sha256, mtimeMs = 150) => ({ sha256, size: 1, mtimeMs });
const unanswered = ({ base = {}, pc = { "here.txt": f("h") }, cloud, sending, keptDirs }) => {
  const plan = planShare({ base: map(base), pc: map(pc), cloud: map(cloud), sending: map(sending), keptDirs });
  return { deletes: plan.deletes.map(({ path, baseSha256 }) => [path, baseSha256]), settled: plan.settled.map(({ path }) => path) };
};

test("a file sent without an answer and gone here: removed only while My Cloud has exactly what was sent, from when it was sent", () => {
  const gone = (there) => unanswered({ cloud: there ? { "a.txt": there } : {}, sending: { "a.txt": sent("a") } });
  for (const at of [100, 150, 200]) assert.deepEqual(gone(on("a", at)), { deletes: [["a.txt", "a"]], settled: [] });
  assert.deepEqual(gone(on("bot")), { deletes: [], settled: ["a.txt"] }, "a bot changed it");
  assert.deepEqual(gone(null), { deletes: [], settled: ["a.txt"] }, "it never landed, or is gone there too");
  assert.deepEqual(gone(on("a", 99)), { deletes: [], settled: ["a.txt"] }, "a bot wrote the same content before it was sent");
  assert.deepEqual(gone(on("a", 201)), { deletes: [], settled: ["a.txt"] }, "a bot wrote the same content once it was no longer being sent");
});

test("a file sent without an answer that is here, kept, being written or renamed never reads as gone", () => {
  const cloud = { "a.txt": on("a") }, sending = { "a.txt": sent("a") };
  const waits = { deletes: [], settled: [] }, settled = { deletes: [], settled: ["a.txt"] };
  assert.deepEqual(unanswered({ pc: { "a.txt": f("a") }, cloud, sending }), settled, "here: recorded by its answer or this listing");
  assert.deepEqual(unanswered({ pc: { "a.txt": f("edited") }, cloud, sending }), settled, "edited here: sent again");
  assert.deepEqual(unanswered({ pc: { "a.txt": { unsettled: true } }, cloud, sending }), waits, "being written, or unreadable");
  assert.deepEqual(unanswered({ pc: { "a.txt": { kept: true } }, cloud, sending }), waits, "a link");
  assert.deepEqual(unanswered({ cloud: { "linked/a.txt": on("a") }, sending: { "linked/a.txt": sent("a") }, keptDirs: ["linked"] }), waits, "under a linked folder");
  assert.deepEqual(unanswered({ pc: { "renamed.txt": f("a") }, cloud, sending }), settled, "renamed");
  assert.deepEqual(unanswered({ pc: { "other.txt": { unsettled: true } }, cloud, sending }), waits, "a file not read yet may be the renamed one");
  assert.deepEqual(unanswered({ base: { "a.txt": f("older") }, pc: { "a.txt": f("a") }, cloud, sending }), settled, "a recorded file goes by its record");
  assert.deepEqual(unanswered({ base: { "a.txt": f("older") }, cloud, sending }), { deletes: [["a.txt", "a"]], settled: ["a.txt"] }, "and is deleted once");
});

test("files sent without an answer count towards asking exactly as recorded ones do", () => {
  const all = Array.from({ length: 60 }, (_, n) => `f${n}.txt`);
  const cloud = new Map(all.map((path) => [path, on(path)]));
  const known = (paths) => new Map(paths.map((path) => [path, on(path)]));
  const asks = (gone, unansweredCount) => planShare({ cloud, pc: known(all.slice(gone)), base: known(all.slice(unansweredCount)), sending: new Map(all.slice(0, unansweredCount).map((path) => [path, sent(path)])) });
  for (const gone of [1, ASK_DELETES_AT - 1, ASK_DELETES_AT, 12, 30, 60]) {
    const recorded = asks(gone, 0);
    for (const count of [1, 6, 20, 60]) {
      const plan = asks(gone, count);
      assert.deepEqual([plan.ask, plan.deletes.map(({ path }) => path).sort()], [recorded.ask, recorded.deletes.map(({ path }) => path).sort()], `${gone} gone, ${count} without an answer`);
    }
  }
  assert.deepEqual([asks(11, 60).ask, asks(12, 60).ask, asks(60, 60).ask], [false, true, true]);
});
