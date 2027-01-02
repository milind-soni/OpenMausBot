import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { foldsNames, listBotFiles, movedFilePath, moveFilesRoute } from "./cloud-send-files.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("which bot files a move carries", () => {
  it("each bot's own folder and its conversations' folders, without memory, skills, the engines' links, installed packages or what the backup leaves out", () => {
    expect(movedFilePath("workspaces/b1/notes.md")).toBe(true);
    expect(movedFilePath("task-workspaces/b1/t1/report.csv")).toBe(true);
    for (const path of ["workspaces/b1/MEMORY.md", "workspaces/b1/memory/log/2026-10-20.md", "workspaces/b1/skills/x/SKILL.md", "workspaces/b1/.claude/skills/x",
      "task-workspaces/b1/t1/.agents/skills/x", "workspaces/b1/node_modules/a/index.js", "task-workspaces/b1/notes.md", "bots/b1/SOUL.md", "workspaces/b1/../b2/x", "workspaces/b1"]) {
      expect(movedFilePath(path), path).toBe(false);
    }
  });

  it("lists them by path, size and sha256, never through a link", async () => {
    const data = mkdtempSync(join(tmpdir(), "omb-files-"));
    mkdirSync(join(data, "workspaces", "b1", "node_modules", "x"), { recursive: true });
    mkdirSync(join(data, "task-workspaces", "b1", "t1"), { recursive: true });
    writeFileSync(join(data, "workspaces", "b1", "notes.md"), "hello");
    writeFileSync(join(data, "workspaces", "b1", "node_modules", "x", "i.js"), "no");
    writeFileSync(join(data, "task-workspaces", "b1", "t1", "r.csv"), "a,b");
    writeFileSync(join(data, "secret.txt"), "outside");
    symlinkSync(join(data, "secret.txt"), join(data, "workspaces", "b1", "link.txt"));
    expect(await listBotFiles(data, ["b1", "../x"])).toEqual([{ path: "workspaces/b1/notes.md", size: 5, sha256: sha("hello") },
      { path: "task-workspaces/b1/t1/r.csv", size: 3, sha256: sha("a,b") }]);
  });
});

describe("bot-file digests after a timestamp-preserving edit", () => {
  it.each(["overwrite", "replace"])("rechecks a same-size file after %s with its old mtime", async (operation) => {
    const data = mkdtempSync(join(tmpdir(), "omb-files-digest-"));
    const path = "workspaces/b1/notes.md";
    const full = join(data, path);
    const old = new Date("2020-01-01T00:00:00Z");
    mkdirSync(join(data, "workspaces", "b1"), { recursive: true });
    writeFileSync(full, "first");
    utimesSync(full, old, old);
    expect(await listBotFiles(data, ["b1"])).toEqual([{ path, size: 5, sha256: sha("first") }]);
    if (operation === "replace") {
      const replacement = join(data, "replacement.md");
      writeFileSync(replacement, "later");
      utimesSync(replacement, old, old);
      renameSync(replacement, full);
    } else {
      writeFileSync(full, "later");
      utimesSync(full, old, old);
    }
    expect(await listBotFiles(data, ["b1"])).toEqual([{ path, size: 5, sha256: sha("later") }]);
    expect(await listBotFiles(data, ["b1"])).toEqual([{ path, size: 5, sha256: sha("later") }]);
  });
});

describe("My Cloud takes a file", () => {
  const data = mkdtempSync(join(tmpdir(), "omb-files-"));
  const owner = { person: "p_owner", name: "Amit" };
  let movedTo: { at: number } | undefined;
  const deps = (who: typeof owner | null = owner) => ({ dataDir: data, bots: () => [{ id: "b1", ...(movedTo ? { movedTo } : {}) }], owner: () => who });
  const read = async (query = "") => {
    let answered: { files: Array<{ path: string; sha256: string; came?: string; was?: string }>; left?: boolean; folds?: { case?: true; accents?: true }; respells?: boolean } | undefined;
    await moveFilesRoute(deps(), { path: "/api/cloud-send/files", method: "GET", url: new URL(`http://127.0.0.1/api/cloud-send/files${query}`), auth: {} as never, req: {} as never,
      res: { setHeader() {} } as never, json: ((_res: unknown, _status: number, body: typeof answered) => { answered = body; }) as never, readBody: (async () => null) as never });
    return answered!;
  };
  const listing = async () => (await read()).files;
  /** The check's word that all of these files stand where the bot goes, but those named. */
  const left = async (files: Array<{ path: string; sha256: string }>, but: string[] = []) => (await read(`?left=${sha(files.map((entry) => `${entry.path}\0${entry.sha256}\n`).join(""))}`
    + (but.length ? `&but=${but.map((name) => sha(`workspaces/b1/${name}`).slice(0, 16)).join(".")}` : ""))).left;
  async function send(query: Record<string, string | number>, bytes: string, who: typeof owner | null = owner) {
    let answered: { status: number; body: any } | undefined;
    const url = new URL(`http://127.0.0.1/api/cloud-send/files?${new URLSearchParams(Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])))}`);
    await moveFilesRoute(deps(who), { path: "/api/cloud-send/files", method: "POST", url, auth: {} as never, req: Readable.from([Buffer.from(bytes)]) as never,
      res: { setHeader() {} } as never, json: ((_res: unknown, status: number, value: unknown) => { answered = { status, body: value }; }) as never, readBody: (async () => null) as never });
    return answered!;
  }
  const file = (path: string, text: string, mode = "new", extra: Record<string, string> = {}) => ({ path, size: Buffer.byteLength(text), sha256: sha(text), mode, ...extra });

  it("stores an empty file and accepts a retry without losing it", async () => {
    const f = file("task-workspaces/b1/empty/.gitkeep", "");
    expect(await send({ ...f, offset: 0 }, "")).toEqual({ status: 201, body: { stored: true } });
    expect(readFileSync(join(data, f.path))).toEqual(Buffer.alloc(0));
    expect(await send({ ...f, offset: 0 }, "")).toEqual({ status: 201, body: { stored: false } });
    expect(await listBotFiles(data, ["b1"])).toContainEqual({ path: f.path, size: 0, sha256: sha("") });
    expect(readdirSync(join(data, "tmp", "move-files")).filter((name) => name.endsWith(".partial"))).toEqual([]);
  });

  it("only replaces a file with an empty one when its expected hash still matches", async () => {
    const path = "workspaces/b1/cleared.txt";
    mkdirSync(join(data, "workspaces", "b1"), { recursive: true });
    writeFileSync(join(data, path), "keep until the sender agrees");
    const f = file(path, "");
    expect(await send({ ...f, offset: 0 }, "")).toEqual({ status: 409, body: { conflict: true } });
    expect(await send({ ...f, mode: "replace", expect: sha("another version"), offset: 0 }, "")).toEqual({ status: 409, body: { conflict: true } });
    expect(readFileSync(join(data, path), "utf8")).toBe("keep until the sender agrees");
    expect(await send({ ...f, mode: "replace", expect: sha("keep until the sender agrees"), offset: 0 }, "")).toEqual({ status: 201, body: { stored: true } });
    expect(readFileSync(join(data, path))).toEqual(Buffer.alloc(0));
  });

  it("in parts, from where its copy ends, and only whole and as sent", async () => {
    const text = "first part|second part";
    const f = file("workspaces/b1/notes.md", text);
    expect(await send({ ...f, offset: 0 }, "first part|")).toEqual({ status: 200, body: { received: 11 } });
    expect(await send({ ...f, offset: 0 }, "first part|"), "a part that does not start where its copy ends").toEqual({ status: 409, body: { received: 11 } });
    expect(await send({ ...f, offset: 11 }, "second part")).toEqual({ status: 201, body: { stored: true } });
    expect(readFileSync(join(data, "workspaces", "b1", "notes.md"), "utf8")).toBe(text);
    const wrong = file("workspaces/b1/wrong.md", "expected");
    expect((await send({ ...wrong, offset: 0 }, "otherwis")).status).toBe(422);
    expect(existsSync(join(data, "workspaces", "b1", "wrong.md"))).toBe(false);
    expect(readdirSync(join(data, "tmp", "move-files")).filter((name) => name.endsWith(".partial"))).toEqual([]);
  });

  it("never over a file it has: a different one there is a conflict, replaced only when it is still the one the move put there", async () => {
    mkdirSync(join(data, "workspaces", "b1"), { recursive: true });
    writeFileSync(join(data, "workspaces", "b1", "plan.md"), "My Cloud's own");
    const mine = file("workspaces/b1/plan.md", "this computer's");
    expect(await send({ ...mine, offset: 0 }, "this computer's")).toEqual({ status: 409, body: { conflict: true } });
    expect(readFileSync(join(data, "workspaces", "b1", "plan.md"), "utf8")).toBe("My Cloud's own");
    expect(await send({ ...mine, mode: "replace", expect: sha("something else"), offset: 15 }, "")).toEqual({ status: 409, body: { conflict: true } });
    expect(await send({ ...mine, path: "workspaces/b1/plan (Mac).md", offset: 0 }, "this computer's"), "the part it holds already goes beside").toEqual({ status: 409, body: { received: 15 } });
    expect(await send({ ...mine, path: "workspaces/b1/plan (Mac).md", offset: 15 }, "")).toEqual({ status: 201, body: { stored: true } });
    expect(readFileSync(join(data, "workspaces", "b1", "plan (Mac).md"), "utf8")).toBe("this computer's");
    const newer = file("workspaces/b1/plan (Mac).md", "this computer's, edited", "replace", { expect: sha("this computer's") });
    expect((await send({ ...newer, offset: 0 }, "this computer's, edited")).status).toBe(201);
    expect(readFileSync(join(data, "workspaces", "b1", "plan (Mac).md"), "utf8")).toBe("this computer's, edited");
  });

  it("says in its listing what a move last put at each path, also once the file is another one, and nothing of a file no move brought", async () => {
    const listed = async () => {
      let files: Array<{ path: string; came?: string }> = [];
      await moveFilesRoute(deps(), { path: "/api/cloud-send/files", method: "GET", url: new URL("http://127.0.0.1/api/cloud-send/files"), auth: {} as never, req: {} as never,
        res: { setHeader() {} } as never, json: ((_res: unknown, _status: number, body: { files: typeof files }) => { files = body.files; }) as never, readBody: (async () => null) as never });
      return (name: string) => files.find((entry) => entry.path === `workspaces/b1/${name}`);
    };
    mkdirSync(join(data, "workspaces", "b1"), { recursive: true });
    writeFileSync(join(data, "workspaces", "b1", "own.md"), "made here");
    const brought = file("workspaces/b1/brought.md", "brought");
    expect((await send({ ...brought, offset: 0 }, "brought")).status).toBe(201);
    expect((await listed())("brought.md")).toMatchObject({ came: sha("brought") });
    expect((await listed())("own.md")).not.toHaveProperty("came");
    // Edited with its old date kept: what came is still said, and it is no longer that.
    writeFileSync(join(data, "workspaces", "b1", "brought.md"), "changed here");
    utimesSync(join(data, "workspaces", "b1", "brought.md"), new Date(2020, 1, 1), new Date(2020, 1, 1));
    expect((await listed())("brought.md")).toMatchObject({ sha256: sha("changed here"), came: sha("brought") });
    expect((await send({ ...file("workspaces/b1/brought.md", "next", "replace", { expect: sha("changed here") }), offset: 0 }, "next")).status).toBe(201);
    expect((await listed())("brought.md")).toMatchObject({ sha256: sha("next"), came: sha("next") });
    // A line cut short by a crash, and many that no longer count: the last whole one for each path does.
    const record = join(data, "move-files", "b1.ndjson");
    writeFileSync(record, `${`${JSON.stringify(["workspaces/b1/brought.md", sha("older")])}\n`.repeat(3_000)}${JSON.stringify(["workspaces/b1/brought.md", sha("last")])}\n["workspaces/b1/bro`);
    expect((await listed())("brought.md")).toMatchObject({ came: sha("last") });
    expect(readFileSync(record, "utf8")).toBe(`${JSON.stringify(["workspaces/b1/brought.md", sha("last")])}\n`);
  });

  it("keeps in its record only files that are there when it writes it again, also where most are gone", async () => {
    movedTo = undefined;
    const record = join(data, "move-files", "b1.ndjson"), gone = Array.from({ length: 1_500 }, (_, at) => JSON.stringify([`workspaces/b1/gone-${at}.md`, sha("x")]));
    writeFileSync(join(data, "workspaces", "b1", "brought.md"), "here");
    writeFileSync(record, `${[...gone, JSON.stringify(["workspaces/b1/brought.md", sha("here")])].join("\n")}\n`);
    expect((await listing()).find((entry) => entry.path === "workspaces/b1/brought.md")).toMatchObject({ came: sha("here") });
    expect(readFileSync(record, "utf8")).toBe(`${JSON.stringify(["workspaces/b1/brought.md", sha("here")])}\n`);
  });

  it("knows a file that is still what its bot left with, also from two places ago, and by no time the disk keeps", async () => {
    const at = (name: string) => join(data, "workspaces", "b1", name), old = new Date(2020, 1, 1), team = { id: "team-1", name: "Cloud" };
    const came = async (name: string) => (await listing()).find((entry) => entry.path === `workspaces/b1/${name}`)?.came;
    const names = ["left.md", "edited.md", "late.md", "swapped/page.md", "beside.md"], all = async () => Promise.all([...names, "unpacked.md"].map(came));
    mkdirSync(at("swapped")); mkdirSync(at("mine"));
    for (const name of names) writeFileSync(at(name), "as it left");
    writeFileSync(at("mine/page.md"), "the person's own, from before the bot left");
    // What a move put here before is still said to the place it came from, on every pass of the bot's way out.
    expect((await send({ ...file("workspaces/b1/carried.md", "newer", "new"), offset: 0 }, "newer")).status).toBe(201);
    writeFileSync(at("carried.md"), "worked on here");
    movedTo = { team, state: "moving", at: 5 } as never;
    writeFileSync(at("late.md"), "before the last pass");
    expect([await came("carried.md"), await came("carried.md")]).toEqual([sha("newer"), sha("newer")]);
    // Only what the check read, and only while the bot is held to leave.
    expect(await left((await listing()).slice(1))).toBe(false);
    movedTo = undefined;
    expect(await left(await listing())).toBe(false);
    movedTo = { team, state: "moving", at: 5 } as never;
    expect(await left(await listing(), ["beside.md"])).toBe(true);
    writeFileSync(at("late.md"), "after it, and carried by none");
    movedTo = { team, state: "moved", at: 9 } as never;
    writeFileSync(at("edited.md"), "since then");
    writeFileSync(at("unpacked.md"), "an old one, put here since");
    for (const name of ["edited.md", "unpacked.md"]) utimesSync(at(name), old, old);
    // A folder put in the place of another keeps every time of the files in it.
    renameSync(at("swapped"), at("was")); renameSync(at("mine"), at("swapped"));
    expect(await all(), "one kept beside another there is not what stands there").toEqual([sha("as it left"), undefined, undefined, undefined, undefined, undefined]);
    expect(await came("carried.md")).toBe(sha("worked on here"));
    // On its way back, and once that stopped: what the way back put here counts from then on.
    movedTo = { team, state: "moving", back: true, at: 20 } as never;
    expect((await send({ ...file("workspaces/b1/left.md", "from there", "replace", { expect: sha("as it left") }), offset: 0 }, "from there")).status).toBe(201);
    movedTo = { team, state: "moved", at: 20 } as never;
    expect(await came("left.md")).toBe(sha("from there"));
    writeFileSync(at("left.md"), "as it left");
    expect(await came("left.md"), "put back by the person").toBe(sha("from there"));
    movedTo = undefined;
    expect(await came("carried.md"), "while the bot lives here any file may be newer").toBe(sha("newer"));
    // It leaves again, and nothing says which files stand there this time: what the last time said is over.
    movedTo = { team, state: "moving", at: 30 } as never;
    await listing();
    movedTo = { team, state: "moved", at: 31 } as never;
    expect(await came("carried.md")).toBe(sha("newer"));
    movedTo = undefined;
  });

  it("gives a file the spelling its name has where the bot comes from, on a disk that tells the two apart: only the one named, never over another", async () => {
    const at = (name: string) => join(data, "workspaces", "b1", name), path = (name: string) => `workspaces/b1/${name}`;
    const respell = (was: string, name: string, text: string, who: typeof owner | null = owner) => send({ path: path(name), was: path(was), sha256: sha(text) }, "", who);
    mkdirSync(at("src/button"), { recursive: true });
    for (const name of ["index.tsx", "style.css"]) expect((await send({ ...file(path(`src/button/${name}`), "one"), offset: 0 }, "one")).status).toBe(201);
    expect((await respell("src/button/index.tsx", "src/Button/index.tsx", "one", null)).status).toBe(403);
    expect((await respell("src/button/index.tsx", "src/other/index.tsx", "one")).status, "another name").toBe(400);
    expect((await send({ path: "workspaces/b1/src/Button/index.tsx", was: "workspaces/B1/src/button/index.tsx", sha256: sha("one") }, "")).status, "another bot").toBe(400);
    const { folds, respells } = await read();
    expect(respells).toBe(folds?.case && folds.accents ? undefined : true);
    if (folds?.case) { expect(await respell("src/button/index.tsx", "src/Button/index.tsx", "one")).toEqual({ status: 409, body: { respelled: false } }); return; }
    expect(await respell("src/button/index.tsx", "src/Button/index.tsx", "since changed")).toEqual({ status: 409, body: { respelled: false } });
    for (const name of ["index.tsx", "style.css"]) expect(await respell(`src/button/${name}`, `src/Button/${name}`, "one")).toEqual({ status: 200, body: { respelled: true } });
    expect(readdirSync(at("src")), "the folder it left empty is gone").toEqual(["Button"]);
    expect((await listing()).filter((entry) => entry.path.includes("/src/"))).toMatchObject([{ path: path("src/Button/index.tsx"), came: sha("one") }, { path: path("src/Button/style.css"), came: sha("one") }]);
    mkdirSync(at("src/button")); writeFileSync(at("src/button/style.css"), "another");
    expect(await respell("src/Button/style.css", "src/button/style.css", "one")).toEqual({ status: 409, body: { respelled: false } });
    expect([readFileSync(at("src/Button/style.css"), "utf8"), readFileSync(at("src/button/style.css"), "utf8")]).toEqual(["one", "another"]);
    symlinkSync(at("src/Button"), at("linked"));
    expect((await respell("linked/index.tsx", "Linked/index.tsx", "one")).status, "never through a link").toBe(409);
  });

  it("says which name a file had before it was renamed only in case or accents, once no move knows the new one and the old one is gone", async () => {
    const at = (name: string) => join(data, "workspaces", "b1", name), was = async () => (await listing()).filter((entry) => entry.was).map((entry) => [entry.path, entry.was]);
    mkdirSync(at("lib/table"), { recursive: true });
    for (const name of ["lib/table/row.ts", "lib/plan.md"]) expect((await send({ ...file(`workspaces/b1/${name}`, "one"), offset: 0 }, "one")).status).toBe(201);
    expect(await was()).toEqual([]);
    renameSync(at("lib/table"), at("lib/Table")); renameSync(at("lib/plan.md"), at("lib/other.md"));
    appendFileSync(join(data, "move-files", "b1.ndjson"), (JSON.stringify(["obsolete", sha("old")]) + "\n").repeat(1_100));
    const renamed = [["workspaces/b1/lib/Table/row.ts", "workspaces/b1/lib/table/row.ts"]];
    expect(await was()).toEqual(renamed);
    // Said on every pass of the way out, and no more once it stands there under its new name.
    movedTo = { state: "moving", at: 40 } as never;
    expect([await was(), await was()]).toEqual([renamed, renamed]);
    expect(await left(await listing())).toBe(true);
    movedTo = undefined;
    expect(await was()).toEqual([]);
    renameSync(at("lib/Table"), at("lib/table"));
    expect(await was(), "and back").toEqual([["workspaces/b1/lib/table/row.ts", "workspaces/b1/lib/Table/row.ts"]]);
    if ((await read()).folds?.case) return;
    mkdirSync(at("lib/TABLE")); writeFileSync(at("lib/TABLE/row.ts"), "two");
    expect(await was(), "two that both could be it").toEqual([]);
  });

  it("sets each file of a bot coming back aside in a place of its own, and is a conflict when it can't: nothing here is written over", async () => {
    const path = "workspaces/b1/again.md", kept = join(data, "move-back-kept"), full = join(data, path), at = (hold: string) => join(kept, hold, path);
    movedTo = { team: { id: "team-1", name: "Cloud" }, state: "moving", back: true, at: 7 } as never;
    const pass = async (text: string, expects: string) => (await send({ ...file(path, text, "replace", { expect: sha(expects) }), offset: 0 }, text));
    writeFileSync(full, "from before");
    expect(await pass("first pass", "from before")).toEqual({ status: 201, body: { stored: true, setAside: true } });
    expect((await pass("second pass", "first pass")).status).toBe(201);
    expect([readFileSync(full, "utf8"), readFileSync(at("b1-7"), "utf8"), existsSync(at("b1-7-2"))], "what the first pass brought is not kept").toEqual(["second pass", "from before", false]);
    writeFileSync(full, "edited in between");
    expect((await pass("third pass", "edited in between")).status).toBe(201);
    expect([readFileSync(full, "utf8"), readFileSync(at("b1-7"), "utf8"), readFileSync(at("b1-7-2"), "utf8")]).toEqual(["third pass", "from before", "edited in between"]);
    renameSync(kept, `${kept}-real`);
    writeFileSync(kept, "no folder");
    expect(await pass("fourth pass", "third pass")).toEqual({ status: 409, body: { conflict: true } });
    expect(readFileSync(full, "utf8")).toBe("third pass");
    movedTo = undefined;
  });

  it("asks the disk which names it takes for one", async () => {
    const { folds } = await foldsNames(data), there = (name: string) => existsSync(join(data, "workspaces", "b1", name));
    writeFileSync(join(data, "workspaces", "b1", "R\u00e9sum\u00e9.md"), "x");
    expect({ case: folds?.case === true, accents: folds?.accents === true }).toEqual({ case: there("r\u00e9sum\u00e9.md"), accents: there("Re\u0301sume\u0301.md") });
    expect(readdirSync(join(data, "tmp", "move-files")).filter((name) => name.includes("-A"))).toEqual([]);
  });

  it("hands main a part of a bot file, never through a link", async () => {
    mkdirSync(join(data, "workspaces", "b1"), { recursive: true });
    writeFileSync(join(data, "workspaces", "b1", "part.md"), "0123456789");
    writeFileSync(join(data, "outside.md"), "secret");
    symlinkSync(join(data, "outside.md"), join(data, "workspaces", "b1", "linked.md"));
    const read = async (path: string, offset: number, length: number) => {
      let status = 0, bytes: Buffer = Buffer.alloc(0);
      const url = new URL(`http://127.0.0.1/api/cloud-send/files?${new URLSearchParams({ path, offset: String(offset), length: String(length) })}`);
      await moveFilesRoute(deps(), { path: "/api/cloud-send/files", method: "GET", url, auth: {} as never, req: {} as never,
        res: { setHeader() {}, writeHead: (code: number) => { status = code; }, end: (body: Buffer) => { bytes = body; } } as never,
        json: ((_res: unknown, code: number) => { status = code; }) as never, readBody: (async () => null) as never });
      return { status, text: bytes.toString() };
    };
    expect(await read("workspaces/b1/part.md", 3, 4)).toEqual({ status: 200, text: "3456" });
    expect((await read("workspaces/b1/linked.md", 0, 6)).status).toBe(404);
    expect((await read("workspaces/b1/MEMORY.md", 0, 6)).status).toBe(404);
  });

  it("only from its owner, only for a bot it has, and only a bot file a move carries", async () => {
    expect((await send({ ...file("workspaces/b1/x.md", "x"), offset: 0 }, "x", null)).status).toBe(403);
    expect((await send({ ...file("workspaces/b2/x.md", "x"), offset: 0 }, "x")).status).toBe(409);
    expect((await send({ ...file("workspaces/b1/MEMORY.md", "x"), offset: 0 }, "x")).status).toBe(400);
    expect((await send({ ...file("workspaces/b1/../../escape.md", "x"), offset: 0 }, "x")).status).toBe(400);
  });
});
