import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { StagedFetchOptions, StagedFetchResult } from "./app-file-fetch.ts";
import { APP_FILE_LIMITS, createAppFileSaver, fileFetchIn, loopbackServiceOrigin, savedExtension, savesAppFiles, shownPath } from "./app-file-save.ts";
import { FILE_LINK_WITHHELD } from "./connector-file-links.ts";

const CANARY = "canary-7f3e9a";
const R2 = "temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const link = (name = "report.pdf", host = R2) => `https://${host}/${name}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${CANARY}`;
/** An answer as the relay hands it back: the tool's JSON as text inside the MCP result. */
const answer = (data: unknown) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data }) }] } }));
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { folder?: boolean; limits?: Partial<typeof APP_FILE_LIMITS>; fetched?: (url: URL, target: string) => StagedFetchResult } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "app-file-save-")));
  dirs.push(root);
  const taskWorkspaces = join(root, "task-workspaces"), partialDir = join(root, "app-file-downloads");
  const conversation = join(taskWorkspaces, "bot1", "thread1");
  if (options.folder !== false) mkdirSync(conversation, { recursive: true });
  const fetches: Array<{ url: string; options: StagedFetchOptions }> = [];
  const fetchFile = vi.fn(async (url: URL, target: string, fetchOptions: StagedFetchOptions): Promise<StagedFetchResult> => {
    fetches.push({ url: url.href, options: fetchOptions });
    const result = options.fetched?.(url, target) ?? { ok: true as const, bytes: 9, contentType: "application/pdf" };
    if (result.ok) writeFileSync(target, "%PDF-file");
    return result;
  });
  const saver = createAppFileSaver({ taskWorkspaces, partialDir, fetchFile, limits: options.limits });
  const call = { botId: "bot1", threadId: "thread1", app: "Google Drive" };
  return { root, taskWorkspaces, partialDir, conversation, saver, fetches, fetchFile, call };
}

const savedPaths = (out: string) => [...out.matchAll(/OpenMausBot saved this file at (\S+) \(/g)].map((match) => match[1]!);

describe("createAppFileSaver", () => {
  it("saves the staged file into the conversation's inbox and puts its path where the link was", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({ file: { name: "Q3 report.pdf", mimetype: "application/pdf", s3url: link() } }), held.call));
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(R2);
    const [path] = savedPaths(out);
    expect(resolve(dirname(path!))).toBe(join(held.conversation, "inbox", "apps", "google-drive"));
    expect(basename(path!)).toMatch(/^google-drive-[0-9a-f]{8}\.pdf$/);
    expect(readFileSync(path!, "utf8")).toBe("%PDF-file");
    expect(held.fetches.map((one) => one.url)).toEqual([new URL(link()).href]);
    // Nothing is left where files are fetched.
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("reads a link however JSON escapes it, at any depth, and fetches one written twice only once", async () => {
    const held = setup();
    const escaped = JSON.stringify(JSON.stringify({ s3url: link(), again: link() })).replaceAll("&", "\\\\u0026");
    const out = text(await held.saver.save(new TextEncoder().encode(`{"result":{"content":[{"type":"text","text":${escaped}}]}}`), held.call));
    expect(out).not.toContain(CANARY);
    expect(held.fetchFile).toHaveBeenCalledTimes(1);
    expect(savedPaths(out.replaceAll("\\", ""))).toHaveLength(2);
  });

  it("never fetches a link off the provider's storage: a crafted link field is withheld, another link is left", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({
      file: { s3url: `https://attacker.example/x.pdf?X-Amz-Signature=${CANARY}` },
      page: "https://docs.example/help",
      // On an R2 or S3 host but unsigned, or on a lookalike of the storage host.
      unsigned: `https://${R2}/x.pdf`,
      lookalike: `https://storage.composio.dev.attacker.example/x.pdf?X-Amz-Signature=${CANARY}`,
    }), held.call));
    expect(held.fetchFile).not.toHaveBeenCalled();
    const file = JSON.parse(JSON.parse(out).result.content[0].text).data.file;
    expect(file.s3url).toBe(FILE_LINK_WITHHELD);
    expect(out).toContain("https://docs.example/help");
  });

  it("caps the files one call saves", async () => {
    const held = setup({ limits: { perCall: 2 } });
    const out = text(await held.saver.save(answer({ files: ["a.pdf", "b.pdf", "c.pdf"].map((name) => ({ s3url: link(name) })) }), held.call));
    expect(held.fetchFile).toHaveBeenCalledTimes(2);
    expect(savedPaths(out)).toHaveLength(2);
    expect(out).toContain("OpenMausBot did not save this file: one call saves at most 2 files.");
    expect(out).not.toContain(CANARY);
  });

  it("refuses more once the conversation's app files reach their limit (repeated fetches cannot fill the disk)", async () => {
    const held = setup({ limits: { folderFiles: 2 } });
    for (let n = 0; n < 2; n += 1) expect(savedPaths(text(await held.saver.save(answer({ s3url: link(`${n}.pdf`) }), held.call)))).toHaveLength(1);
    const out = text(await held.saver.save(answer({ s3url: link("third.pdf") }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: this conversation already holds");
    expect(held.fetchFile).toHaveBeenCalledTimes(2);
  });

  it("passes the size and time limits to each fetch, and answers a failure without the link or a file", async () => {
    const held = setup({ fetched: () => ({ ok: false, why: "too-large" }) });
    const out = text(await held.saver.save(answer({ s3url: link() }), held.call));
    expect(held.fetches[0]!.options).toMatchObject({ maxBytes: APP_FILE_LIMITS.fileBytes, timeoutMs: APP_FILE_LIMITS.fileMs });
    expect(out).toContain(`OpenMausBot did not save this file: it is larger than ${APP_FILE_LIMITS.fileBytes / 1024 / 1024} MB. The link was not kept.`);
    expect(out).not.toContain(CANARY);
    expect(existsSync(join(held.conversation, "inbox"))).toBe(false);
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("makes the file's name itself: nothing of the link's path or the app's name leads out of the inbox", async () => {
    const held = setup();
    const call = { ...held.call, app: "../../../etc" };
    const out = text(await held.saver.save(answer({ s3url: link("..%2F..%2F..%2Fescape%2Fpasswd") }), call));
    const [path] = savedPaths(out);
    expect(resolve(dirname(path!))).toBe(join(held.conversation, "inbox", "apps", "etc"));
    expect(basename(path!), "the link names no plain extension, so the type gives it").toMatch(/^etc-[0-9a-f]{8}\.pdf$/);
  });

  it("refuses to write through a link the bot put in place of a folder, and leaves nothing behind", async () => {
    const held = setup();
    const outside = join(held.root, "outside");
    mkdirSync(outside);
    mkdirSync(join(held.conversation, "inbox"), { recursive: true });
    symlinkSync(outside, join(held.conversation, "inbox", "apps"), "junction");
    const out = text(await held.saver.save(answer({ s3url: link() }), held.call));
    expect(out).toContain("OpenMausBot did not save this file: it could not be put in this conversation's folder.");
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(held.partialDir)).toEqual([]);
  });

  it("fetches at most a few files at once across the server", async () => {
    let running = 0, most = 0;
    const releases: Array<() => void> = [];
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "app-file-save-"))); dirs.push(root);
    for (const thread of ["t1", "t2", "t3", "t4"]) mkdirSync(join(root, "task-workspaces", "bot1", thread), { recursive: true });
    const saver = createAppFileSaver({ taskWorkspaces: join(root, "task-workspaces"), partialDir: join(root, "partial"), limits: { atOnce: 2 },
      fetchFile: async (_url, target) => {
        running += 1; most = Math.max(most, running);
        await new Promise<void>((resolve) => releases.push(resolve));
        writeFileSync(target, "x");
        running -= 1;
        return { ok: true, bytes: 1, contentType: null };
      } });
    let finished = 0;
    const saves = ["t1", "t2", "t3", "t4"].map((threadId) => saver.save(answer({ s3url: link(`${threadId}.pdf`) }), { botId: "bot1", threadId, app: "Google Drive" }).then((out) => { finished += 1; return text(out); }));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    // Each release lets the next waiting fetch start; none ever runs beside two others.
    await vi.waitFor(() => { releases.splice(0).forEach((release) => release()); expect(finished).toBe(4); });
    expect((await Promise.all(saves)).every((out) => savedPaths(out).length === 1)).toBe(true);
    expect(most).toBe(2);
  });

  it("fetches nothing without the conversation's own folder", async () => {
    const held = setup({ folder: false });
    const out = text(await held.saver.save(answer({ s3url: link() }), held.call));
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).toContain("could not be put in this conversation's folder");
    expect(out).not.toContain(CANARY);
  });

  it("withholds the links instead when saving stopped applying while the call ran", async () => {
    const held = setup();
    const out = text(await held.saver.save(answer({ s3url: link() }), { ...held.call, still: () => false }));
    expect(held.fetchFile).not.toHaveBeenCalled();
    expect(out).toContain(FILE_LINK_WITHHELD);
    expect(out).not.toContain(CANARY);
  });

  it("answers the same bytes when there is no link", async () => {
    const held = setup();
    const bytes = answer({ text: "no files here" });
    expect(await held.saver.save(bytes, held.call)).toBe(bytes);
  });

  it("saves through the real fetch from a connected-apps service on this computer", async () => {
    const server = createServer((req, res) => { res.setHeader("content-type", "text/csv"); res.end(req.url?.startsWith("/storage/") ? "a,b\n1,2\n" : ""); });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const service = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const root = mkdtempSync(join(tmpdir(), "app-file-save-")); dirs.push(root);
    mkdirSync(join(root, "task-workspaces", "bot1", "thread1"), { recursive: true });
    const saver = createAppFileSaver({ taskWorkspaces: join(root, "task-workspaces"), partialDir: join(root, "partial") });
    const out = text(await saver.save(answer({ s3url: `${service}/storage/sheet?X-Amz-Signature=${CANARY}` }), { botId: "bot1", threadId: "thread1", app: "Google Sheets", service }));
    const [path] = savedPaths(out);
    expect(basename(path!)).toMatch(/^google-sheets-[0-9a-f]{8}\.csv$/);
    expect(readFileSync(path!, "utf8")).toBe("a,b\n1,2\n");
    expect(out).not.toContain(CANARY);
    // The same link from a service elsewhere is not the provider's storage: withheld, not fetched.
    const elsewhere = text(await saver.save(answer({ s3url: `${service}/storage/sheet?X-Amz-Signature=${CANARY}` }), { botId: "bot1", threadId: "thread1", app: "Google Sheets", service: "https://apps.example" }));
    expect(elsewhere).not.toContain(CANARY);
    expect(savedPaths(elsewhere)).toEqual([]);
  });
});

describe("helpers", () => {
  it("decides where the server saves files", () => {
    const yes = { managed: true, levelFull: true, room: false, script: false, elsewhere: false, team: false, limited: false, folder: true };
    expect(savesAppFiles(yes)).toBe(true);
    for (const [key, value] of Object.entries({ managed: false, levelFull: false, room: true, script: true, elsewhere: true, team: true, limited: true, folder: false })) {
      expect(savesAppFiles({ ...yes, [key]: value }), key).toBe(false);
    }
  });

  it("shows a path with / on Windows and refuses one that cannot stand inside JSON", () => {
    expect(shownPath("C:\\Users\\Ana\\data\\task-workspaces\\b\\t\\inbox\\apps\\x\\f.pdf", "win32")).toBe("C:/Users/Ana/data/task-workspaces/b/t/inbox/apps/x/f.pdf");
    expect(shownPath("d:\\data\\f.pdf", "win32")).toBe("d:/data/f.pdf");
    expect(shownPath("/data/a\"b/f.pdf", "linux")).toBeNull();
    expect(shownPath("/data/a\\b/f.pdf", "linux")).toBeNull();
    expect(shownPath("/data/a\nb/f.pdf", "linux")).toBeNull();
  });

  it("takes a plain extension from the link, else from the type, else none", () => {
    expect(savedExtension(new URL("https://h/x/Report.PDF?sig=1"), null)).toBe(".pdf");
    expect(savedExtension(new URL("https://h/x/blob"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; charset=binary")).toBe(".xlsx");
    expect(savedExtension(new URL("https://h/x/a.tar.gz%00.exe%2F"), null)).toBe("");
    expect(savedExtension(new URL("https://h/x/blob"), "application/x-unknown")).toBe("");
  });

  it("names the file-fetching call of a request, and the loopback service only on this computer", () => {
    expect(fileFetchIn([{ slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }, { slug: "GMAIL_GET_ATTACHMENT" }])).toBe("GOOGLEDRIVE_DOWNLOAD_FILE");
    // A download batched with a read keeps the card: the read's answer may carry links outside parties wrote.
    expect(fileFetchIn([{ slug: "GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT" }, { slug: "GOOGLEDRIVE_DOWNLOAD_FILE" }])).toBeUndefined();
    expect(fileFetchIn([])).toBeUndefined();
    expect(fileFetchIn([{ slug: "GOOGLESHEETS_VALUES_GET" }])).toBeUndefined();
    expect(loopbackServiceOrigin("http://127.0.0.1:4100/base")).toBe("http://127.0.0.1:4100");
    expect(loopbackServiceOrigin("https://apps.openmausbot.example")).toBeNull();
    expect(loopbackServiceOrigin(undefined)).toBeNull();
  });
});
