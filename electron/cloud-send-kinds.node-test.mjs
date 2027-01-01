import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createMoveKinds, fileArrived, foldFor, keptBoth, loose, planFiles } from "./cloud-send-kinds.mjs";
import { AT_ONCE } from "./cloud-send-together.mjs";
import { growToFit, moveFit } from "./cloud-space.mjs";

const GB = 1024 ** 3;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const file = (path, text) => ({ path, size: Buffer.byteLength(text), sha256: sha(text) });

test("a file arriving beside My Cloud's own different one keeps its name with this computer's after it", () => {
  assert.equal(keptBoth("workspaces/b1/notes.md", "Amit's MacBook Air"), "workspaces/b1/notes (Amit's MacBook Air).md");
  assert.equal(keptBoth("task-workspaces/b1/t1/Makefile", "Mac/../x"), "task-workspaces/b1/t1/Makefile (Mac .. x)");
  assert.equal(keptBoth("workspaces/b1/.env.local", ""), "workspaces/b1/.env (this computer).local");
});

test("a file has arrived when My Cloud holds its bytes at its path, or beside a file of its own under its name", () => {
  const notes = file("workspaces/b1/notes.md", "mine");
  const there = (entries) => new Map(entries.map((entry) => [entry.path, entry]));
  assert.equal(fileArrived(notes, there([file("workspaces/b1/notes.md", "mine")])), true);
  assert.equal(fileArrived(notes, there([file("workspaces/b1/notes.md", "theirs"), file("workspaces/b1/notes (Mac).md", "mine")])), true);
  assert.equal(fileArrived(notes, there([file("workspaces/b1/notes.md", "theirs"), file("workspaces/b1/other (Mac).md", "mine")])), false);
  assert.equal(fileArrived(notes, there([file("workspaces/b1/notes (Mac).md", "theirs")])), false);
});

test("each file goes new, replaces the one the move put there and only it, or goes beside My Cloud's own: never over it", () => {
  const here = [file("workspaces/b1/new.md", "n"), file("workspaces/b1/same.md", "s"), file("workspaces/b1/edited.md", "e2"), file("workspaces/b1/theirs.md", "mine")];
  const there = new Map([file("workspaces/b1/same.md", "s"), file("workspaces/b1/edited.md", "e1"), file("workspaces/b1/theirs.md", "their own")].map((entry) => [entry.path, entry]));
  const plan = planFiles(here, there, { "workspaces/b1/edited.md": sha("e1"), "workspaces/b1/theirs.md": sha("older") }, "Mac");
  assert.deepEqual(plan.map(({ path, to, mode, expect, kept }) => ({ path, to, mode, expect, kept })), [
    { path: "workspaces/b1/new.md", to: "workspaces/b1/new.md", mode: "new", expect: undefined, kept: undefined },
    { path: "workspaces/b1/edited.md", to: "workspaces/b1/edited.md", mode: "replace", expect: sha("e1"), kept: undefined },
    { path: "workspaces/b1/theirs.md", to: "workspaces/b1/theirs (Mac).md", mode: "new", expect: undefined, kept: true },
  ]);
});

test("a file of a bot coming back takes its place there only where the one there is known to be older; anything else is kept beside", () => {
  const at = (name) => `workspaces/b1/${name}.md`;
  const goes = (here, there, returning = new Set(["b1"])) => planFiles(here, new Map(there.map((entry) => [entry.path, entry])), {}, "Mac", returning).map(({ to, mode, expect }) => [to, mode, expect]);
  const newer = file(at("plan"), "newer"), older = file(at("plan"), "older");
  const place = [[at("plan"), "replace", sha("older")]], beside = [[at("plan (Mac)"), "new", undefined]];
  assert.deepEqual(goes([{ ...newer, came: sha("older") }], [older]), place, "the bot left with that very file");
  assert.deepEqual(goes([newer], [{ ...older, came: sha("older") }]), place, "a move put it there, and nobody changed it since");
  assert.deepEqual(goes([newer, file(at("plan (My Cloud)"), "older")], [older]), [...place, [at("plan (My Cloud)"), "new", undefined]], "the bot brings it along beside its own");
  assert.deepEqual(goes([{ ...newer, came: sha("first") }], [{ ...older, came: sha("first") }]), beside, "changed in both places");
  assert.deepEqual(goes([newer], [older]), beside, "from before a move wrote down what it put where");
  assert.deepEqual(goes([{ ...newer, came: sha("older") }], [older], new Set()), beside, "a bot that is not coming back");
});

test("a file one of the two disks knows under another spelling of its name is that file: it arrives there, and is not missing", () => {
  const at = (name) => `workspaces/b1/${name}`, held = (...files) => new Map(files.map((entry) => [entry.path, entry]));
  const mac = foldFor({}, { folds: { case: true, accents: true } });
  const goes = (here, there, { sent = {}, fold = mac } = {}) => planFiles(here, there, sent, "Studio", new Set(["b1"]), fold).map(({ to, mode }) => [to, mode]);
  assert.deepEqual([foldFor({}, {}), foldFor(undefined, null)], [null, null], "nor a server too old to say");
  // Renamed only in case, in accents, or by its folder.
  for (const [now, was] of [["Notes.md", "notes.md"], ["re\u0301sume\u0301.md", "r\u00e9sum\u00e9.md"], ["Docs/plan.md", "docs/plan.md"]]) {
    const same = held(file(at(was), "one"));
    assert.equal(fileArrived(file(at(now), "one"), same, mac), true);
    assert.equal(fileArrived(file(at(now), "one"), same), false, "on a disk that tells them apart it is another file");
    assert.deepEqual(goes([file(at(now), "one")], same), []);
    assert.deepEqual(goes([{ ...file(at(now), "two"), came: sha("one") }], same), [[at(was), "replace"]], "a newer one takes its place there");
    assert.deepEqual(goes([file(at(now), "two")], same, { sent: { [at(was)]: sha("one") } }), [[at(was), "replace"]]);
    const beside = keptBoth(at(now), "Studio");
    assert.deepEqual(goes([file(at(now), "two")], same), [[beside, "new"]], "both changed: both are kept");
    assert.equal(fileArrived(file(at(now), "two"), held(...same.values(), file(keptBoth(at(was), "Studio"), "two")), mac), true);
  }
  // Two files here that only one of them can be there: the other goes beside, and is no gap from then on.
  const two = [file(at("a.md"), "small"), file(at("A.md"), "big")], there = held(file(at("a.md"), "small"));
  assert.deepEqual(goes(two, there), [[at("A.md"), "new"]]);
  assert.equal(fileArrived(two[1], held(...there.values(), file(at("A (Studio).md"), "big")), mac), true);
  // Two there that this side's disk would take for one: which of them it is nobody knows.
  assert.deepEqual(goes([{ ...file(at("b.md"), "new"), came: sha("x") }], held(file(at("B.md"), "x"), file(at("b.MD"), "x"))), [[at("b.md"), "new"]]);
  // Both here and both there: neither ever takes the other's place, however the hashes cross.
  const pair = [{ ...file(at("c.md"), "one"), came: sha("two") }, { ...file(at("C.md"), "two"), came: sha("one") }];
  assert.deepEqual(goes(pair, held(file(at("C.md"), "one"))).filter(([to]) => to === at("c.md")), []);
  assert.deepEqual(goes([{ ...file(at("c.md"), "three"), came: sha("two") }, file(at("C.md"), "four")], held(file(at("c.MD"), "two"))), [[at("c.md"), "new"], [at("C.md"), "new"]]);
  const letters = foldFor({ folds: { case: true } });
  assert.deepEqual([["\u0131", "i"], ["\u0131", "I"], ["\u00df", "ss"], ["\u1e9e", "\u00df"], ["\u03a3", "\u03c2"], ["K", "k"]].map(([a, b]) => letters(`${a}.md`) === letters(`${b}.md`)), [false, false, false, true, true, true]);
  // Letters only some disks take for one: the same bytes are there under either name, and no other file ever gives way to it.
  for (const [now, was] of [["stra\u00dfe.md", "strasse.md"], ["STRASSE.md", "stra\u00dfe.md"], ["\ufb01n.md", "fin.md"], ["\u0390.md", "\u0399\u0308\u0301.md"]]) {
    const same = held(file(at(was), "one"));
    assert.equal(fileArrived(file(at(now), "one"), same, loose(mac)), true, now);
    assert.deepEqual(goes([file(at(now), "one")], same), []);
    assert.equal(fileArrived(file(at(now), "two"), held(...same.values(), file(keptBoth(at(was), "Studio"), "two")), loose(mac)), true, "beside, by either name");
  }
  assert.deepEqual(goes([{ ...file(at("stra\u00dfe.md"), "two"), came: sha("one") }], held({ ...file(at("strasse.md"), "one"), came: sha("one") })), [[at("stra\u00dfe.md"), "new"]]);
  assert.deepEqual(goes([file(at("stra\u00dfe.md"), "one"), file(at("strasse.md"), "one")], held(file(at("strasse.md"), "one"))), [[at("stra\u00dfe.md"), "new"]], "both here: both go");
  assert.equal(foldFor({ folds: { case: true } })("\u00c9.md") === foldFor({ folds: { case: true } })("e\u0301.md"), false, "a disk that ignores case alone");
});

test("no file takes the name another is kept beside under: the next name that is free there, on a conflict too", async () => {
  const at = (name) => `workspaces/b1/${name}.md`;
  const plan = file(at("plan"), "newer"), copy = file(at("plan (Mac)"), "a copy");
  const goes = (here, there, sent = {}) => planFiles(here, new Map(there.map((entry) => [entry.path, entry])), sent, "Mac").map(({ to, mode }) => [to, mode]);
  assert.deepEqual(goes([plan, copy], [file(at("plan"), "theirs")]), [[at("plan (Mac 2)"), "new"], [at("plan (Mac)"), "new"]]);
  assert.deepEqual(goes([plan], [file(at("plan"), "theirs"), file(at("plan (Mac)"), "last trip's")]), [[at("plan (Mac 2)"), "new"]]);
  assert.deepEqual(goes([plan], [file(at("plan"), "theirs"), file(at("plan (Mac)"), "last pass's")], { [at("plan (Mac)")]: sha("last pass's") }), [[at("plan (Mac)"), "replace"]], "what an earlier pass put beside for it");
  assert.equal(fileArrived(plan, new Map([[at("plan (Mac 2)"), file(at("plan (Mac 2)"), "newer")]])), true);
  for (const label of ["a".repeat(80), `${"a".repeat(57)}\u{20bb7}b`, `${"a".repeat(57)} b`]) {
    const second = keptBoth(plan.path, label, 2);
    assert.equal(fileArrived(plan, new Map([[second, file(second, "newer")]])), true, second);
  }
  // Written there between the listing and the file: both names are taken by then.
  const sides = filesSides({ here: [{ ...plan, text: "newer" }], conflictAt: [at("plan"), at("plan (Mac)")] });
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual([sides.failed, [...sides.stored.keys()]], [[], [at("plan (Mac 2)")]]);
});

test("room on My Cloud: a move's files need their size once, a whole-workspace copy three times; a volume grows in the Admin's steps", async () => {
  assert.equal(moveFit({ localBytes: GB, freeBytes: 2 * GB, copies: 1 }).fit, "now");
  assert.equal(moveFit({ localBytes: GB, freeBytes: 2 * GB }).fit, "never");
  assert.deepEqual(moveFit({ localBytes: 15 * GB, freeBytes: 2 * GB, volumeBytes: 10 * GB, disk: { maxBytes: 50 * GB }, copies: 1 }), { fit: "grow", neededBytes: 15 * GB + 256 * 1024 ** 2,
    freeBytes: 2 * GB, maxBytes: 50 * GB, sizeGb: 30 });
  assert.equal(moveFit({ localBytes: 60 * GB, freeBytes: 2 * GB, volumeBytes: 10 * GB, disk: { maxBytes: 50 * GB }, copies: 1 }).fit, "never");
  const fit = { neededBytes: 100, sizeGb: 20 };
  let free = 10;
  assert.equal(await growToFit(fit, { grow: async () => { free = 200; return { supported: true }; }, free: async () => free, sleep: async () => {} }), "grown");
  assert.equal(await growToFit(fit, { grow: async () => ({ supported: false }), free: async () => 0 }), "unsupported");
  assert.equal(await growToFit(fit, { grow: async () => ({ supported: true, refused: true }), free: async () => 0 }), "full");
  assert.equal(await growToFit(fit, { grow: async () => { throw new Error("down"); }, free: async () => 0 }), "unavailable");
  let clock = 0;
  assert.equal(await growToFit(fit, { grow: async () => ({ supported: true }), free: async () => 10, sleep: async (ms) => { clock += ms; }, now: () => clock, timeoutMs: 10_000 }), "unavailable");
});

test("files renamed here only in case get that name there first, on a disk that tells the two apart, and only for a bot coming back", async () => {
  const at = (name) => `workspaces/b1/${name}`, one = (name, text, was) => ({ ...file(at(name), text), text, ...(was ? { was: at(was) } : {}) });
  const here = [one("Button/index.tsx", "two", "button/index.tsx"), one("Button/new.tsx", "new"), one("Button/style.css", "css", "button/style.css"), one("Button/theme.css", "mine", "button/theme.css")];
  const held = [{ ...file(at("button/index.tsx"), "one"), came: sha("one") }, file(at("button/style.css"), "css"), file(at("button/theme.css"), "theirs")];
  const goes = async (more, returning = true) => {
    const sides = filesSides({ here, there: held, folds: { case: true }, ...more });
    sides.state.files[at("button/index.tsx")] = sha("one");
    sides.ctx.cloudItems = new Map([["bot:b1", { returning }]]);
    await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
    return { sides, failed: sides.failed, there: Object.fromEntries([...sides.stored.values()].map((entry) => [entry.path.slice(at("").length), entry.sha256]).sort()) };
  };
  const { sides, failed, there } = await goes({ respells: true });
  assert.deepEqual([failed, there], [[], { "Button/index.tsx": sha("two"), "Button/new.tsx": sha("new"), "Button/style.css": sha("css"), "Button/theme (Mac).css": sha("mine"), "Button/theme.css": sha("theirs") }]);
  assert.equal(sides.state.files[at("Button/index.tsx")], sha("two"));
  assert.equal(sides.state.files[at("button/index.tsx")], undefined);
  for (const [more, returning] of [[{}, true], [{ respells: true }, false]]) assert.ok("button/index.tsx" in (await goes(more, returning)).there, "as it was before: a server that can't, a bot that is not coming back");
  assert.deepEqual((await goes({ respells: true, refuses: [at("Button/style.css")] })).there["button/style.css"], sha("css"), "one that can't be renamed keeps its name");
  await assert.rejects(goes({ respells: true, breaksAt: at("Button/style.css") }), "with no answer nothing is planned by a name that may be gone");
});

/** This computer's files and My Cloud, which keeps what it takes; `free`: its free bytes. */
function filesSides({ here, there = [], free = 1e12, volume = 1e12, disk = null, grow = null, conflictAt = [], folds = null, respells = false, refuses = [], breaksAt = null }) {
  const stored = new Map(there.map((entry) => [entry.path, { ...entry }]));
  const uploads = [], failed = [];
  const parts = new Map();
  const listings = [];
  const session = {
    call: async (method, route, body) => {
      const listing = /^\/api\/cloud-send\/files(?:\?bot=([\w-]+))?$/u.exec(route);
      if (method === "GET" && listing) {
        listings.push(route);
        const files = [...stored.values()].filter((entry) => !listing[1] || entry.path.split("/")[1] === listing[1]);
        return { ok: true, status: 200, body: { files, space: { freeBytes: typeof free === "function" ? free() : free, volumeBytes: volume }, ...(respells ? { respells } : {}) } };
      }
      if (method === "POST" && route === "/api/cloud-send/chats/attachments") return { ok: true, status: 200, body: { missing: body.names } };
      throw new Error(`unexpected ${method} ${route}`);
    },
    upload: async (route, bytes) => {
      const query = new URL(`http://x${route}`).searchParams;
      const path = query.get("path"), offset = Number(query.get("offset")), size = Number(query.get("size"));
      if (query.has("was")) {
        if (path === breaksAt) return { ok: false, status: 502, body: null };
        const old = stored.get(query.get("was"));
        if (refuses.includes(path) || old?.sha256 !== query.get("sha256") || stored.has(path)) return { ok: false, status: 409, body: { respelled: false } };
        stored.delete(old.path);
        stored.set(path, { ...old, path });
        return { ok: true, status: 200, body: { respelled: true } };
      }
      uploads.push([path, offset, bytes.length]);
      const key = `${query.get("sha256")}`;
      const held = parts.get(key) ?? 0;
      if (offset !== held) return { ok: false, status: 409, body: { received: held } };
      parts.set(key, held + bytes.length);
      if (held + bytes.length < size) return { ok: true, status: 200, body: { received: held + bytes.length } };
      if (conflictAt.includes(path) || (stored.has(path) && query.get("mode") !== "replace")) return { ok: false, status: 409, body: { conflict: true } };
      stored.set(path, { path, size, sha256: query.get("sha256") });
      parts.delete(key);
      return { ok: true, status: 201, body: { stored: true } };
    },
  };
  const texts = new Map(here.map((entry) => [entry.path, entry.text]));
  const state = { files: {} };
  const kinds = createMoveKinds({
    localJson: async (route) => {
      if (route === "/api/cloud-send/files") return { files: here.map(({ text: _text, ...entry }) => entry), ...(folds ? { folds } : {}) };
      if (route === "/api/cloud-send/chats?attachments=1") return { attachments: [{ name: "a.png", size: 1000 }] };
      throw new Error(`unexpected ${route}`);
    },
    localBytes: async (route) => {
      const query = new URL(`http://x${route}`).searchParams;
      return new Uint8Array(Buffer.from(texts.get(query.get("path"))).subarray(Number(query.get("offset")), Number(query.get("offset")) + Number(query.get("length"))));
    },
    localSend: async () => ({ ok: true, status: 200 }), entry: () => state, persist() {}, progress() {},
    refusal: (answer, fallback) => answer.body?.error ?? fallback,
    ...(disk || grow ? { space: { disk: () => disk, grow } } : {}),
  });
  const ctx = { origin: "https://omb-u-1.fly.dev", session, result: { failed } };
  return { kinds, ctx, stored, uploads, failed, state, listings };
}

test("the bots' files go once My Cloud has room for them and the attachments still to go; on a conflict, beside My Cloud's own", async () => {
  const notes = { ...file("workspaces/b1/notes.md", "mine"), text: "mine" };
  const sides = filesSides({ here: [notes, { ...file("workspaces/other/x.md", "x"), text: "x" }], there: [file("workspaces/b1/notes.md", "their own")] });
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(sides.failed, []);
  assert.deepEqual([...sides.stored.keys()].sort(), ["workspaces/b1/notes (Mac).md", "workspaces/b1/notes.md"]);
  assert.equal(sides.stored.get("workspaces/b1/notes.md").sha256, sha("their own"), "My Cloud's own file is never written over");
  assert.deepEqual(sides.ctx.result.files, { sent: 1, kept: 1 });
  assert.deepEqual(sides.state.files, { "workspaces/b1/notes (Mac).md": sha("mine") });
  assert.deepEqual(sides.listings, ["/api/cloud-send/files?bot=b1"], "My Cloud lists the files of the bots that go, a bot at a time, never every bot's at once");
});

for (const otherPath of ["workspaces/b1/report (Mac).txt", "workspaces/b1/report (Mac).md.backup", "workspaces/b1/report (Mac)/copy).md"]) {
  test(`moves report.md even when its bytes already exist at ${otherPath}`, async () => {
    const report = { ...file("workspaces/b1/report.md", "report"), text: "report" };
    const sides = filesSides({ here: [report], there: [file(otherPath, "report")] });

    await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");

    assert.equal(sides.stored.get(report.path)?.sha256, report.sha256);
    assert.equal(sides.stored.get(otherPath)?.sha256, report.sha256);
    assert.deepEqual(sides.ctx.result.files, { sent: 1, kept: 0 });
    assert.deepEqual(sides.failed, []);
  });
}

test("recognizes actual kept-both names for dotted, extensionless and dotfile names", () => {
  for (const path of ["workspaces/b1/report.md", "workspaces/b1/Makefile", "workspaces/b1/.env", "task-workspaces/b1/t1/.env.local"]) {
    const source = file(path, "report");
    const sibling = file(keptBoth(path, "陈的 Mac"), "report");
    assert.equal(fileArrived(source, new Map([[sibling.path, sibling]])), true);
  }
});

test("does not resend a kept-both copy whose truncated computer label ends in a space", async () => {
  const report = { ...file("workspaces/b1/report.md", "report"), text: "report" };
  const label = `${"a".repeat(59)} b`;
  const copy = file(keptBoth(report.path, label), "report");
  assert.equal(copy.path, `workspaces/b1/report (${"a".repeat(59)} ).md`);
  const sides = filesSides({ here: [report], there: [file(report.path, "their own"), copy] });

  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], label);

  assert.deepEqual(sides.uploads, []);
  assert.deepEqual(sides.ctx.result.files, { sent: 0, kept: 0 });
  assert.deepEqual(sides.failed, []);
  assert.equal(sides.stored.get(report.path).sha256, sha("their own"));
  assert.equal(sides.stored.get(copy.path).sha256, report.sha256);
});

test("only accepts a trailing label space when keptBoth can produce it at the truncation boundary", () => {
  const report = file("workspaces/b1/report.md", "report");
  for (const label of [`${"a".repeat(58)} `, `${"a".repeat(60)} `, `${"a".repeat(58)}  `]) {
    const copy = file(`workspaces/b1/report (${label}).md`, "report");
    assert.equal(fileArrived(report, new Map([[copy.path, copy]])), false);
  }
  const copy = file(keptBoth(report.path, "a".repeat(60)), "report");
  assert.equal(fileArrived(report, new Map([[copy.path, copy]])), true);
});

test("does not accept replacement characters outside a truncated Unicode label's last position", () => {
  const report = file("workspaces/b1/report.md", "report");
  for (const label of [`${"a".repeat(58)}\ufffd`, `${"a".repeat(60)}\ufffd`, `${"a".repeat(29)}\ufffd${"a".repeat(30)}`]) {
    const copy = file(`workspaces/b1/report (${label}).md`, "report");
    assert.equal(fileArrived(report, new Map([[copy.path, copy]])), false);
  }
});

test("does not resend a kept-both copy whose truncated Unicode label is normalized by the upload URL", async () => {
  const report = { ...file("workspaces/b1/report.md", "report"), text: "report" };
  const label = `${"a".repeat(59)}𠮷`;
  const sides = filesSides({ here: [report], there: [file(report.path, "their own")] });

  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], label);

  const storedPath = `workspaces/b1/report (${"a".repeat(59)}\ufffd).md`;
  assert.equal(sides.stored.get(storedPath)?.sha256, report.sha256);
  assert.deepEqual(sides.ctx.result.files, { sent: 1, kept: 1 });
  assert.deepEqual(sides.uploads, [[storedPath, 0, report.size]]);

  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], label);

  assert.deepEqual(sides.uploads, [[storedPath, 0, report.size]]);
  assert.deepEqual(sides.ctx.result.files, { sent: 0, kept: 0 });
  assert.deepEqual(sides.failed, []);
});

test("a file the move put there that conflicts only when it lands goes beside, and a part My Cloud holds already is not sent again", async () => {
  const report = { ...file("workspaces/b1/report.md", "x".repeat(10)), text: "x".repeat(10) };
  const sides = filesSides({ here: [report], conflictAt: ["workspaces/b1/report.md"] });
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(sides.uploads, [["workspaces/b1/report.md", 0, 10], ["workspaces/b1/report (Mac).md", 0, 10], ["workspaces/b1/report (Mac).md", 10, 0]]);
  assert.ok(sides.stored.has("workspaces/b1/report (Mac).md"));
});

/** `sides`' My Cloud, answering each upload only once nothing else can start: how many were under way together at most, and
 * the contents that were under way twice at once, which My Cloud would mix. `broken(path)`: this upload gets no answer. */
function watchUploads(sides, broken = () => false) {
  const upload = sides.ctx.session.upload, underWay = [], seen = { most: 0, mixed: [], paths: [] };
  sides.ctx.session.upload = async (route, bytes) => {
    const query = new URL(`http://x${route}`).searchParams, bytesHash = query.get("sha256");
    if (underWay.includes(bytesHash)) seen.mixed.push(query.get("path"));
    underWay.push(bytesHash);
    seen.most = Math.max(seen.most, underWay.length);
    seen.paths.push(query.get("path"));
    await new Promise((resolve) => setImmediate(resolve));
    underWay.splice(underWay.indexOf(bytesHash), 1);
    if (broken(query.get("path"))) throw new TypeError("fetch failed");
    return upload(route, bytes);
  };
  return seen;
}
const textFile = (path, text) => ({ ...file(path, text), text });

test("small files go several at a time, each once; files of the same bytes, empty ones too, never at the same time", async () => {
  const here = Array.from({ length: 40 }, (_, i) => textFile(`workspaces/b1/f${i}.md`, i < 10 ? "" : i < 20 ? "the same licence" : `file ${i}`));
  const sides = filesSides({ here });
  const seen = watchUploads(sides);
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(sides.failed, []);
  assert.equal(seen.most, AT_ONCE);
  assert.deepEqual(seen.mixed, []);
  assert.deepEqual(seen.paths.toSorted(), here.map((entry) => entry.path).toSorted());
  assert.deepEqual(new Map([...sides.stored].map(([path, held]) => [path, held.sha256])), new Map(here.map((entry) => [entry.path, entry.sha256])));
  assert.deepEqual(sides.state.files, Object.fromEntries(here.map((entry) => [entry.path, entry.sha256])));
  assert.deepEqual(sides.ctx.result.files, { sent: 40, kept: 0 });
});

test("a file kept beside My Cloud's leaves a name that is another file's here to that one; both arrive, in either order", async () => {
  for (const [name, beside] of [["notes", "notes (Mac)"], ["notes.md", "notes (Mac).md"]]) {
    const mine = textFile(`workspaces/b1/${name}`, "mine".repeat(50)), other = textFile(`workspaces/b1/${beside}`, "other");
    const theirs = file(mine.path, "theirs");
    for (const here of [[mine, other], [other, mine]]) {
      const sides = filesSides({ here, there: [theirs] });
      watchUploads(sides);
      await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
      assert.deepEqual(sides.failed, []);
      assert.equal(sides.stored.get(mine.path).sha256, theirs.sha256, "My Cloud's own stays");
      assert.equal(sides.stored.get(other.path).sha256, other.sha256);
      assert.equal(sides.stored.get(keptBoth(mine.path, "Mac", 2)).sha256, mine.sha256);
    }
  }
});

test("a file My Cloud turns out to have when it lands goes beside it under a name no file here has", async () => {
  const mine = textFile("workspaces/b1/notes.md", "mine"), other = textFile("workspaces/b1/notes (Mac).md", "other");
  const sides = filesSides({ here: [other, mine], conflictAt: [mine.path] });
  watchUploads(sides);
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(sides.failed, []);
  assert.equal(sides.stored.get(other.path).sha256, other.sha256);
  assert.equal(sides.stored.get(keptBoth(mine.path, "Mac", 2)).sha256, mine.sha256);
});

test("a file that gets no answer fails alone, also among others of its bytes; the next pass sends only the files that did not arrive", async () => {
  const here = Array.from({ length: 12 }, (_, i) => textFile(`workspaces/b1/f${i}.md`, i < 3 ? "the same" : `file ${i}`));
  const sides = filesSides({ here });
  const lost = ["workspaces/b1/f0.md", "workspaces/b1/f7.md"];
  let down = true;
  const seen = watchUploads(sides, (path) => down && lost.includes(path));
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(sides.failed.map((entry) => entry.key).toSorted(), lost.map((path) => `file:${path}`));
  assert.deepEqual(sides.ctx.result.files, { sent: 10, kept: 0 });
  assert.deepEqual(Object.keys(sides.state.files).filter((path) => lost.includes(path)), [], "a file that did not arrive is never recorded as sent");
  down = false;
  seen.paths.length = 0;
  await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(seen.paths.toSorted(), lost);
  assert.equal(sides.stored.size, 12);
});

test("files My Cloud has no room for are said plainly and none of them goes; a volume that can grow grows first", async () => {
  const big = { ...file("workspaces/b1/big.bin", "b"), size: 40 * GB, text: "b" };
  const full = filesSides({ here: [big], free: GB, volume: 10 * GB, disk: { maxBytes: 20 * GB }, grow: async () => ({ supported: true }) });
  await full.kinds.moveFiles(full.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(full.failed.map((entry) => [entry.key, entry.error]), [["files", "My Cloud does not have enough space for this computer's files. Delete some there, or choose a bigger plan."]]);
  assert.deepEqual(full.uploads, []);

  const small = { ...file("workspaces/b1/small.bin", "s"), text: "s" };
  const grown = [];
  let freeNow = 0;
  const growing = filesSides({ here: [small], free: () => freeNow, volume: 10 * GB, disk: { maxBytes: 50 * GB }, grow: async (sizeGb) => { grown.push(sizeGb); freeNow = GB; return { supported: true }; } });
  await growing.kinds.moveFiles(growing.ctx, [{ id: "b1", name: "Nova" }], "Mac");
  assert.deepEqual(grown, [20], "the volume grows one of the Admin's steps, for the file and the attachment still to go");
  assert.deepEqual(growing.failed, []);
  assert.ok(growing.stored.has("workspaces/b1/small.bin"));
});

test("a volume that could not grow is said, and none of the files goes", async () => {
  const small = { ...file("workspaces/b1/small.bin", "s"), text: "s" };
  for (const [answer, error] of [[{ supported: true, refused: true }, "My Cloud does not have enough space for this computer's files."],
    [{ supported: false }, "My Cloud could not make room for this computer's files just now. It tries again next time."]]) {
    const sides = filesSides({ here: [small], free: 0, volume: 10 * GB, disk: { maxBytes: 50 * GB }, grow: async () => answer });
    await sides.kinds.moveFiles(sides.ctx, [{ id: "b1", name: "Nova" }], "Mac");
    assert.deepEqual(sides.failed.map((entry) => [entry.key, entry.error]), [["files", error]]);
    assert.deepEqual(sides.uploads, []);
  }
});

test("moving a capped routine requires a policy-aware receipt even when the Cloud definition wins", async () => {
  const local = { id: "r1", maxAiRunsPerDay: 5, checkRunTimes: [10] };
  const move = createMoveKinds({ localJson: async () => ({ record: local }), entry: () => ({ on: {} }), persist() {} });
  const row = { kind: "routine", key: "routine:r1" };
  const ctx = { ownMove: true, localItems: new Map(), cloudItems: new Map([[row.key, { parts: { def: "remote" } }]]),
    session: { call: async (method, path, body) => {
      if (method === "GET") return { ok: true, body: { record: { id: "r1", maxAiRunsPerDay: 4, checkRunTimes: [20] } } };
      assert.equal(body.v, 2);
      assert.equal(body.record.maxAiRunsPerDay, 4);
      assert.deepEqual(body.record.checkRunTimes, [10]);
      return { ok: true, body: { v: 1, ok: true } };
    } } };
  await assert.rejects(move.sendKind(ctx, row), /daily AI/i);
});
