import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ModelSelection } from "../contracts.ts";
import { createFileEdits } from "../file-edits.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createFileEditRoutes, handEditTarget, type FileEditRouteDeps } from "./file-edits.ts";
import { dispatchRoutes } from "./pass.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
let root: string;
let workspace: string;
const servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-file-edit-route-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  rmSync(root, { recursive: true, force: true });
});

async function fixture(overrides: Partial<FileEditRouteDeps> = {}) {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Scout" });
  const report = join(workspace, "report.md");
  writeFileSync(report, "# Report\n\nDraft.\n");
  const linked = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `Here it is: [report](${pathToFileURL(report).href})`, from: { botId: bot.id, name: bot.name, color: "#888888" } });
  const unlinked = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "I wrote report.md", from: { botId: bot.id, name: bot.name, color: "#888888" } });
  const fromPerson = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `[report](${pathToFileURL(report).href})` });
  const edits = createFileEdits({ dir: join(root, "data", "file-edits") });
  const deps: FileEditRouteDeps = {
    store, edits,
    sees: () => true,
    mayEdit: () => true,
    threadRefusal: () => null,
    roots: () => [workspace],
    paused: () => false,
    ...overrides,
  };
  const routes = [createFileEditRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (messageId: string, action: string, body: unknown, contentType = "application/json") => {
    const response = await fetch(`${base}/api/threads/${bot.threadId}/messages/${messageId}/file/edit/${action}`, { method: "POST", headers: { "content-type": contentType }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { store, bot, report, linked, unlinked, fromPerson, edits, post };
}

describe("handEditTarget", () => {
  it("is the file a bot's message links, or the file its attached copy came from, and nothing a person sent", () => {
    const link = "[notes](file:///work/notes.md)";
    expect(handEditTarget({ role: "bot", kind: "text", text: link }, "/work/notes.md")).toBe("/work/notes.md");
    expect(handEditTarget({ role: "bot", kind: "text", text: "notes.md is ready" }, "/work/notes.md")).toBeNull();
    expect(handEditTarget({ role: "user", kind: "text", text: link }, "/work/notes.md")).toBeNull();
    const attachments = [{ kind: "file" as const, path: "/data/attachments/a1.md", mime: "text/markdown", name: "notes.md", source: "/work/notes.md" }];
    expect(handEditTarget({ role: "bot", kind: "text", text: "", attachments }, "/data/attachments/a1.md")).toBe("/work/notes.md");
    expect(handEditTarget({ role: "bot", kind: "text", text: "", attachments: [{ kind: "file" as const, path: "/data/attachments/a1.md", mime: "text/markdown", name: "notes.md" }] }, "/data/attachments/a1.md")).toBeNull();
  });
});

describe("POST /api/threads/:threadId/messages/:messageId/file/edit/*", () => {
  it("opens, saves and restores the bot's file the message links", async () => {
    const { report, linked, post } = await fixture();
    const opened = await post(linked.id, "open", { path: report });
    expect(opened).toMatchObject({ status: 200, body: { path: report, text: "# Report\n\nDraft.\n", versions: [] } });

    const saved = await post(linked.id, "save", { path: report, text: "# Report\n\nFinal.\n", base: opened.body.sha });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(readFileSync(report, "utf8")).toBe("# Report\n\nFinal.\n");

    const before = saved.body.versions.find((version: { by: string }) => version.by === "before");
    expect(await post(linked.id, "version", { path: report, id: before.id })).toMatchObject({ status: 200, body: { text: "# Report\n\nDraft.\n" } });
    expect(await post(linked.id, "save", { path: report, text: "# Report\n\nOther.\n", base: opened.body.sha })).toMatchObject({ status: 409, body: { code: "file_changed" } });
  });

  it("refuses a file the message does not share, a person's own message, and malformed requests", async () => {
    const { report, linked, unlinked, fromPerson, post } = await fixture();
    expect(await post(unlinked.id, "open", { path: report })).toMatchObject({ status: 403, body: { code: "not_editable" } });
    expect(await post(fromPerson.id, "open", { path: report })).toMatchObject({ status: 403, body: { code: "not_editable" } });
    expect((await post("m_missing", "open", { path: report })).status).toBe(404);
    expect((await post(linked.id, "open", { path: report }, "text/plain")).status).toBe(415);
    expect((await post(linked.id, "open", {})).status).toBe(403);
    expect((await post(linked.id, "save", { path: report, text: 42 })).status).toBe(400);
    expect((await post(linked.id, "version", { path: report })).status).toBe(400);
    expect((await post(linked.id, "open", { path: "x".repeat(2_000) })).status).toBe(403);
    for (const body of [null, 7, "report.md", [report]]) expect((await post(linked.id, "open", body)).status).toBe(400);
    expect(await post(linked.id, "open", { path: report, failed: null })).toMatchObject({ status: 200, body: { path: report } });
    expect(readFileSync(report, "utf8")).toBe("# Report\n\nDraft.\n");
  });

  it("refuses someone who can't see or change the conversation, and holds saves during a backup", async () => {
    const hidden = await fixture({ sees: () => false });
    expect((await hidden.post(hidden.linked.id, "open", { path: hidden.report })).status).toBe(404);

    const viewer = await fixture({ mayEdit: () => false });
    expect(await viewer.post(viewer.linked.id, "open", { path: viewer.report })).toMatchObject({ status: 403, body: { code: "not_allowed" } });

    const guest = await fixture({ threadRefusal: () => "On this Cloud you can only change conversations you started." });
    const opened = await guest.post(guest.linked.id, "open", { path: guest.report });
    expect(opened.status).toBe(200);
    expect(await guest.post(guest.linked.id, "save", { path: guest.report, text: "x", base: opened.body.sha })).toMatchObject({ status: 403, body: { code: "not_allowed" } });

    const paused = await fixture({ paused: () => true });
    const sha = (await paused.post(paused.linked.id, "open", { path: paused.report })).body.sha;
    expect(await paused.post(paused.linked.id, "save", { path: paused.report, text: "x", base: sha })).toMatchObject({ status: 409, body: { code: "paused" } });
    expect(readFileSync(paused.report, "utf8")).toBe("# Report\n\nDraft.\n");
  });

  it("answers a body that is too large with 413 and leaves the file alone", async () => {
    const { report, linked, post } = await fixture();
    const sha = (await post(linked.id, "open", { path: report })).body.sha;
    const response = await post(linked.id, "save", { path: report, text: "\u0001".repeat(1_000_000), base: sha });
    expect(response.status).toBe(413);
    expect(readFileSync(report, "utf8")).toBe("# Report\n\nDraft.\n");
  });
});
