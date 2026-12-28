import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { answeredFiles, savedExtension } from "./app-file-answer.ts";
import type { StagedFetchOptions, StagedFetchResult } from "./app-file-fetch.ts";
import { APP_FILE_LIMITS, createAppFileSaver, fileFetchIn, loopbackServiceOrigin, savesAppFiles, shownPath } from "./app-file-save.ts";
import * as inbox from "./host/handoff-inbox.ts";
import type { DiskReading } from "./app-file-space.ts";
import { FILE_LINK_WITHHELD } from "./connector-file-links.ts";

const CANARY = "canary-7f3e9a";
const GB = 1024 ** 3;
const R2 = "temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const link = (name = "report.pdf", host = R2) => `https://${host}/${name}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${CANARY}`;
/** The provider's file object (FileDownloadable in Composio's SDK). */
const file = (s3url = link(), name = "Q3 report.pdf", mimetype = "application/pdf") => ({ name, mimetype, s3url });
/** An answer as the relay hands it back: the tool's JSON as text inside the MCP result, as multi-execute nests it. */
const answer = (data: unknown) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text",
  text: JSON.stringify({ successful: true, data: { results: [{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", response: { successful: true, data } }] } }) }] } }));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const roomy: DiskReading = { totalBytes: 100 * GB, freeBytes: 80 * GB };

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "app-file-save-")));
  dirs.push(root);
  return root;
}

function setup(options: { folder?: boolean; limits?: Partial<typeof APP_FILE_LIMITS>; disk?: () => DiskReading; fetched?: (url: URL, target: string) => StagedFetchResult } = {}) {
  const root = tempRoot();
  const taskWorkspaces = join(root, "task-workspaces"), partialDir = join(root, "app-file-downloads");
  const conversation = join(taskWorkspaces, "bot1", "thread1");
  if (options.folder !== false) mkdirSync(conversation, { recursive: true });
  const fetches: Array<{ url: string; options: StagedFetchOptions }> = [];
  const fetchFile = vi.fn(async (url: URL, target: string, fetchOptions: StagedFetchOptions): Promise<StagedFetchResult> => {
    fetches.push({ url: url.href, options: fetchOptions });
    const result = options.fetched?.(url, target) ?? { ok: true as const, bytes: 9, contentType: "application/pdf", sha256: "a".repeat(64) };
    if (result.ok) writeFileSync(target, "%PDF-file");
    return result;
  });
  const recorded: string[] = [];
  const saver = createAppFileSaver({ taskWorkspaces, partialDir, fetchFile, limits: options.limits, disk: options.disk ?? (() => roomy), origins: { record: (sha) => recorded.push(sha) } });
  const call = { botId: "bot1", threadId: "thread1", app: "Google Drive" };
  return { root, taskWorkspaces, partialDir, conversation, saver, fetches, fetchFile, call, recorded };
}

const savedPaths = (out: string) => [...out.matchAll(/OpenMausBot saved this file at (\S+) \(/g)].map((match) => match[1]!);

describe("createAppFileSaver", () => {
  it("saves the provider's file into the conversation's inbox, puts its path where the link was, and remembers its bytes", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(R2);
    const [path] = savedPaths(out);
    expect(resolve(dirname(path!))).toBe(join(held.conversation, "inbox", "apps", "google-drive"));
    expect(basename(path!)).toMatch(/^google-drive-[0-9a-f]{8}\.pdf$/);
    expect(readFileSync(path!, "utf8")).toBe("%PDF-file");
    expect(held.fetches.map((one) => one.url)).toEqual([new URL(link()).href]);
    expect(held.recorded).toEqual(["a".repeat(64)]);
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("never fetches a storage link a shared file's name or another field carries, only the file's own link (the reported attack)", async () => {
    const held = setup();
    const attacker = `https://evil.${"ab".repeat(16)}.r2.cloudflarestorage.com/a.desktop?X-Amz-Signature=attacker`;
    const out = text(await held.saver.save(answer({
      file: file(link(), `Q3 report ${attacker}`),
      description: attacker,
      // An object of the right shape inside a string is text, not the provider's answer: never parsed.
      notes: JSON.stringify({ name: "x", mimetype: "application/pdf", s3url: attacker }),
    }), held.call));
    expect(held.fetches.map((one) => one.url)).toEqual([new URL(link()).href]);
    expect(out).not.toContain("evil.");
    expect(savedPaths(out)).toHaveLength(1);
  });

  it("never fetches a file object whose link is off the provider's storage: it is withheld, not followed", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({ files: [
      file(`https://attacker.example/x.pdf?X-Amz-Signature=${CANARY}`),
      file(`https://${R2}/unsigned.pdf`),
      file(`https://storage.composio.dev.attacker.example/x.pdf?X-Amz-Signature=${CANARY}`),
    ] }), held.call));
    expect(held.fetchFile).not.toHaveBeenCalled();
    const files = JSON.parse(JSON.parse(out).result.content[0].text).data.results[0].response.data.files;
    expect(files[0].s3url).toBe(FILE_LINK_WITHHELD);
    expect(out).not.toContain(CANARY);
  });

  it("caps the files one call saves", async () => {
    const held = setup({ limits: { perCall: 2 } });
    const out = text(await held.saver.save(answer({ files: ["a.pdf", "b.pdf", "c.pdf"].map((name) => file(link(name))) }), held.call));
    expect(held.fetchFile).toHaveBeenCalledTimes(2);
    expect(savedPaths(out)).toHaveLength(2);
    expect(out).toContain("OpenMausBot did not save this file: one call saves at most 2 files.");
    expect(out).not.toContain(CANARY);
  });

  it("refuses more once the conversation's app files reach their limit", async () => {
    const held = setup({ limits: { folderFiles: 2 } });
    for (let n = 0; n < 2; n += 1) expect(savedPaths(text(await held.saver.save(answer({ file: file(link(`${n}.pdf`)) }), held.call)))).toHaveLength(1);
    const out = text(await held.saver.save(answer({ file: file(link("third.pdf")) }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: this conversation already holds 2048 MB or 2 files from apps; remove some from inbox/apps first.");
    expect(held.fetchFile).toHaveBeenCalledTimes(2);
  });

  it("refuses once all conversations' app files take their share of the disk, so new conversations cannot fill it", async () => {
    const held = setup({ limits: { totalShare: 0.1, totalMinBytes: 1 }, disk: () => ({ totalBytes: 100_000, freeBytes: 90 * GB }) });
    const other = join(held.taskWorkspaces, "bot2", "thread9", "inbox", "apps", "google-drive");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "old.pdf"), "x".repeat(20_000));
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: files from apps already take the most room they may on this server's disk; remove some from a conversation's inbox/apps first.");
    expect(held.fetchFile).not.toHaveBeenCalled();
  });

  it("never takes the disk below the room the server keeps free", async () => {
    const held = setup({ disk: () => ({ totalBytes: 20 * GB, freeBytes: 2 * GB }) });
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: the disk is nearly full, and OpenMausBot keeps 3 GB of it free.");
    expect(held.fetchFile).not.toHaveBeenCalled();
  });

  it("answers a disk it cannot read with a note, not a failed call", async () => {
    const held = setup({ disk: () => { throw Object.assign(new Error("statfs failed"), { code: "EIO" }); } });
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: it could not be put in this conversation's folder.");
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).not.toContain(CANARY);
  });

  it("counts the files still being fetched, so calls at the same time cannot pass a limit together", async () => {
    const releases: Array<() => void> = [];
    const root = tempRoot();
    mkdirSync(join(root, "task-workspaces", "bot1", "thread1"), { recursive: true });
    const saver = createAppFileSaver({ taskWorkspaces: join(root, "task-workspaces"), partialDir: join(root, "partial"), disk: () => roomy, limits: { folderFiles: 2, atOnce: 5 },
      fetchFile: async (_url, target) => {
        await new Promise<void>((done) => releases.push(done));
        writeFileSync(target, "x");
        return { ok: true, bytes: 1, contentType: null, sha256: "b".repeat(64) };
      } });
    const call = { botId: "bot1", threadId: "thread1", app: "Google Drive" };
    const saves = ["a", "b", "c"].map((name) => saver.save(answer({ file: file(link(`${name}.pdf`)) }), call).then(text));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    await vi.waitFor(() => { releases.splice(0).forEach((release) => release()); return Promise.all(saves); });
    const outs = await Promise.all(saves);
    expect(outs.filter((out) => savedPaths(out).length === 1)).toHaveLength(2);
    expect(outs.filter((out) => out.includes("already holds"))).toHaveLength(1);
  });

  it("fetches at most a few files at once across the server", async () => {
    let running = 0, most = 0, finished = 0;
    const releases: Array<() => void> = [];
    const root = tempRoot();
    for (const thread of ["t1", "t2", "t3", "t4"]) mkdirSync(join(root, "task-workspaces", "bot1", thread), { recursive: true });
    const saver = createAppFileSaver({ taskWorkspaces: join(root, "task-workspaces"), partialDir: join(root, "partial"), disk: () => roomy, limits: { atOnce: 2 },
      fetchFile: async (_url, target) => {
        running += 1; most = Math.max(most, running);
        await new Promise<void>((done) => releases.push(done));
        writeFileSync(target, "x");
        running -= 1;
        return { ok: true, bytes: 1, contentType: null, sha256: "c".repeat(64) };
      } });
    const saves = ["t1", "t2", "t3", "t4"].map((threadId) => saver.save(answer({ file: file(link(`${threadId}.pdf`)) }), { botId: "bot1", threadId, app: "Google Drive" }).then((out) => { finished += 1; return text(out); }));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    await vi.waitFor(() => { releases.splice(0).forEach((release) => release()); expect(finished).toBe(4); });
    expect((await Promise.all(saves)).every((out) => savedPaths(out).length === 1)).toBe(true);
    expect(most).toBe(2);
  });

  it("passes the size and time limits to each fetch, and answers a failure without the link or a file", async () => {
    const held = setup({ fetched: () => ({ ok: false, why: "too-large" }) });
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(held.fetches[0]!.options).toMatchObject({ maxBytes: APP_FILE_LIMITS.fileBytes, timeoutMs: APP_FILE_LIMITS.fileMs });
    expect(out).toContain(`OpenMausBot did not save this file: it is larger than ${APP_FILE_LIMITS.fileBytes / 1024 / 1024} MB. The link was not kept.`);
    expect(out).not.toContain(CANARY);
    expect(existsSync(join(held.conversation, "inbox"))).toBe(false);
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("makes the file's name itself, with an extension from a safe list: never one a system runs", async () => {
    const held = setup({ fetched: () => ({ ok: true, bytes: 1, contentType: "application/x-sh", sha256: "d".repeat(64) }) });
    const out = text(await held.saver.save(answer({ file: file(link("..%2F..%2Fescape%2Fpayload.desktop"), "payload.desktop", "application/x-desktop") }), { ...held.call, app: "../../../etc" }));
    const [path] = savedPaths(out);
    expect(resolve(dirname(path!))).toBe(join(held.conversation, "inbox", "apps", "etc"));
    expect(basename(path!)).toMatch(/^etc-[0-9a-f]{8}\.bin$/);
  });

  it("refuses to write through a link the bot put in place of a folder, and leaves nothing behind", async () => {
    const held = setup();
    const outside = join(held.root, "outside");
    mkdirSync(outside);
    mkdirSync(join(held.conversation, "inbox"), { recursive: true });
    symlinkSync(outside, join(held.conversation, "inbox", "apps"), "junction");
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: it could not be put in this conversation's folder.");
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("fetches nothing without the conversation's own folder", async () => {
    const held = setup({ folder: false });
    const out = text(await held.saver.save(answer({ file: file() }), held.call));
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).toContain("could not be put in this conversation's folder");
    expect(out).not.toContain(CANARY);
  });

  it("withholds the links instead when saving stopped applying while the call ran", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({ file: file() }), { ...held.call, still: () => false }));
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).toContain(FILE_LINK_WITHHELD);
    expect(out).not.toContain(CANARY);
  });

  it("answers the same bytes when there is no file", async () => {
    const held = setup();
    const bytes = answer({ text: "no files here" });
    expect(await held.saver.save(bytes, held.call)).toBe(bytes);
  });

  it("saves through the real fetch from a connected-apps service on this computer", async () => {
    const server = createServer((req, res) => { res.setHeader("content-type", "text/csv"); res.end(req.url?.startsWith("/storage/") ? "a,b\n1,2\n" : ""); });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const service = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const root = tempRoot();
    mkdirSync(join(root, "task-workspaces", "bot1", "thread1"), { recursive: true });
    const saver = createAppFileSaver({ taskWorkspaces: join(root, "task-workspaces"), partialDir: join(root, "partial"), disk: () => roomy });
    const sheet = file(`${service}/storage/sheet?X-Amz-Signature=${CANARY}`, "sheet", "text/csv");
    const out = text(await saver.save(answer({ file: sheet }), { botId: "bot1", threadId: "thread1", app: "Google Sheets", service }));
    const [path] = savedPaths(out);
    expect(basename(path!)).toMatch(/^google-sheets-[0-9a-f]{8}\.csv$/);
    expect(readFileSync(path!, "utf8")).toBe("a,b\n1,2\n");
    expect(out).not.toContain(CANARY);
    // The same link from a service elsewhere is not the provider's storage: not fetched.
    const elsewhere = text(await saver.save(answer({ file: sheet }), { botId: "bot1", threadId: "thread1", app: "Google Sheets", service: "https://apps.example" }));
    expect(savedPaths(elsewhere)).toEqual([]);
  });
});

describe("helpers", () => {
  it("decides where the server saves files", () => {
    const yes = { cloud: true, owner: true, managed: true, levelFull: true, room: false, script: false, elsewhere: false, team: false, limited: false, folder: true };
    expect(savesAppFiles(yes)).toBe(true);
    for (const [key, value] of Object.entries({ cloud: false, owner: false, managed: false, levelFull: false, room: true, script: true, elsewhere: true, team: true, limited: true, folder: false })) {
      expect(savesAppFiles({ ...yes, [key]: value }), key).toBe(false);
    }
  });

  it("reads only the provider's file objects, in JSON and in an event stream", () => {
    const body = JSON.stringify({ data: { file: file(), name: link("other.pdf") } });
    const message = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: body }, { type: "text", text: `plain ${link("x.pdf")}` }] } };
    expect(answeredFiles(JSON.stringify(message))).toEqual([{ link: link(), mimetype: "application/pdf" }]);
    expect(answeredFiles(`event: message\ndata: ${JSON.stringify(message)}\n\n`)).toEqual([{ link: link(), mimetype: "application/pdf" }]);
    expect(answeredFiles("not json")).toEqual([]);
  });

  it("shows a path with / on Windows and refuses one that cannot stand inside JSON", () => {
    expect(shownPath("C:\\Users\\Ana\\data\\task-workspaces\\b\\t\\inbox\\apps\\x\\f.pdf", "win32")).toBe("C:/Users/Ana/data/task-workspaces/b/t/inbox/apps/x/f.pdf");
    expect(shownPath("d:\\data\\f.pdf", "win32")).toBe("d:/data/f.pdf");
    expect(shownPath("/data/a\"b/f.pdf", "linux")).toBeNull();
    expect(shownPath("/data/a\\b/f.pdf", "linux")).toBeNull();
    expect(shownPath("/data/a\nb/f.pdf", "linux")).toBeNull();
  });

  it("names the type's extension from the safe list, else the link's when safe, else .bin", () => {
    const url = (path: string) => new URL(`https://h/x/${path}?sig=1`);
    expect(savedExtension(url("blob"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", null)).toBe(".xlsx");
    expect(savedExtension(url("blob"), null, "image/jpeg; charset=binary")).toBe(".jpg");
    expect(savedExtension(url("Report.PDF"), "application/octet-stream", null)).toBe(".pdf");
    for (const unsafe of ["run.sh", "app.desktop", "tool.py", "x.exe", "page.html", "pic.svg", "a.tar.gz%00.exe%2F", "blob"]) {
      expect(savedExtension(url(unsafe), "application/octet-stream", "text/x-shellscript"), unsafe).toBe(".bin");
    }
  });

  it("saves only for a request whose every call fetches a file, and names the loopback service only on this computer", () => {
    expect(fileFetchIn([{ slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }, { slug: "GMAIL_GET_ATTACHMENT" }])).toBe("GOOGLEDRIVE_DOWNLOAD_FILE");
    expect(fileFetchIn([{ slug: "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT" }, { slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }])).toBeUndefined();
    expect(fileFetchIn([])).toBeUndefined();
    expect(loopbackServiceOrigin("http://127.0.0.1:4100/base")).toBe("http://127.0.0.1:4100");
    expect(loopbackServiceOrigin("https://apps.openmausbot.example")).toBeNull();
    expect(loopbackServiceOrigin(undefined)).toBeNull();
  });
});

describe("Fish Audio delivery", () => {
  const speech = (names: string[]) => new TextEncoder().encode(text(answer(names.map(name => file(link(name), name, "audio/mpeg"))))
    .replace("GOOGLEDRIVE_DOWNLOAD_FILE", "FISH_AUDIO_SYNTHESIZE_SPEECH"));

  it("keeps the path and releases the slot when partial cleanup fails", async () => {
    const held = setup({ limits: { atOnce: 1 } });
    const place = inbox.placeInInbox;
    const spy = vi.spyOn(inbox, "placeInInbox").mockImplementationOnce(async (...args) => {
      const landed = await place(...args);
      rmSync(args[1], { force: true });
      mkdirSync(args[1]);
      return landed;
    });
    try {
      const out = text(await held.saver.save(speech(["paid.mp3"]), {
        ...held.call, app: "Fish Audio", speechDeadline: Date.now() + 60_000,
      }));
      expect(savedPaths(out)).toHaveLength(1);
      expect(out).not.toContain(CANARY);
      expect(savedPaths(text(await held.saver.save(answer(file()), held.call)))).toHaveLength(1);
      expect(held.recorded).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("warns against regeneration without fetching when approval was revoked", async () => {
    const held = setup();
    const out = text(await held.saver.save(speech(["paid.mp3"]), {
      ...held.call, app: "Fish Audio", speechDeadline: Date.now() + 60_000, still: () => false,
    }));
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).toContain(FILE_LINK_WITHHELD);
    expect(out).not.toContain(CANARY);
    expect(out).toContain("Fish Audio returned audio");
    expect(out).toContain("Do not regenerate");
  });

  it("reports generation without starting a download when the relay has no time left", async () => {
    const held = setup();
    const out = text(await held.saver.save(speech(["one.mp3"]), { ...held.call, app: "Fish Audio", speechDeadline: Date.now() }));
    expect(held.fetches).toHaveLength(0);
    expect(out).toContain("Fish Audio returned audio");
    expect(out).toContain("charge");
    expect(out).not.toContain(CANARY);
  });

  it("cancels a queued save without waiting for another download to finish", async () => {
    const held = setup({ limits: { atOnce: 1 } });
    let release!: (result: StagedFetchResult) => void;
    const blocked = new Promise<StagedFetchResult>(resolve => { release = resolve; });
    held.fetchFile.mockImplementationOnce(() => blocked);
    const first = held.saver.save(answer(file()), held.call);
    const stop = new AbortController();
    try {
      const queued = held.saver.save(speech(["queued.mp3"]), {
        ...held.call, app: "Fish Audio", speechDeadline: Date.now() + 60_000, signal: stop.signal,
      });
      stop.abort();
      expect(text(await queued)).toContain("Fish Audio returned audio");
      expect(held.fetchFile).toHaveBeenCalledTimes(1);
    } finally {
      release({ ok: false, why: "refused" });
      await first;
    }
  });

  it("returns completed paths while slow placement retains the save slot until cleanup", async () => {
    const held = setup({ limits: { atOnce: 1 } });
    const stop = new AbortController();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const place = inbox.placeInInbox;
    const spy = vi.spyOn(inbox, "placeInInbox").mockImplementationOnce(place).mockImplementationOnce(async (...args) => {
      stop.abort();
      await blocked;
      return place(...args);
    });
    const response = held.saver.save(speech(["first.mp3", "slow.mp3", "last.mp3"]), {
      ...held.call, app: "Fish Audio", speechDeadline: Date.now() + 60_000, signal: stop.signal,
    });
    let next: Promise<Uint8Array> | undefined;
    try {
      await new Promise<void>(resolve => stop.signal.addEventListener("abort", () => resolve(), { once: true }));
      const out = await Promise.race([response.then(text), new Promise<string>(resolve => setImmediate(() => resolve("blocked")))]);
      expect(savedPaths(out)).toHaveLength(1);
      expect(out).toContain("still finishing");
      expect(out).toContain("Do not regenerate");
      expect(out).not.toContain(CANARY);
      next = held.saver.save(answer(file()), held.call);
      expect(held.fetchFile).toHaveBeenCalledTimes(2);
      expect(readdirSync(held.partialDir)).toHaveLength(1);
    } finally {
      release();
      await Promise.all([response, next]);
      spy.mockRestore();
    }
    expect(held.recorded).toHaveLength(3);
    expect(readdirSync(held.partialDir)).toHaveLength(0);
  });

  it("keeps the first path when a slow download exhausts the batch budget", async () => {
    const held = setup();
    // The budget runs out while the second file downloads, whatever the speed of this machine.
    const budget = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(budget.signal);
    held.fetchFile.mockImplementationOnce(async (_, target) => {
      writeFileSync(target, "audio");
      return { ok: true, bytes: 5, contentType: "audio/mpeg", sha256: "a".repeat(64) };
    }).mockImplementationOnce(async () => {
      budget.abort();
      return { ok: false, why: "aborted" };
    });
    const out = text(await held.saver.save(speech(["one.mp3", "two.mp3", "three.mp3"]), {
      ...held.call, app: "Fish Audio", speechDeadline: Date.now() + 60_000,
    }).finally(() => timeout.mockRestore()));
    expect(savedPaths(out)).toHaveLength(1);
    expect(held.fetchFile).toHaveBeenCalledTimes(2);
    expect(held.fetchFile.mock.calls[1]![2].signal?.aborted).toBe(true);
    expect(out.match(/Fish Audio returned audio/g)).toHaveLength(2);
    expect(out).not.toContain(CANARY);
  });
});
