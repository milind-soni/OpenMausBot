// End-to-end: a bot on a real server and a real agents proxy publishes a page from its working folder, republishes it
// to the same link, and the person unpublishes it from the card. The desktop's pages access arrives on the private
// parent port; one loopback stub stands in for the Admin's token route and the pages Worker. No external service is reached.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { PublishedPagesStore } from "./pages/store.ts";
import { FAKE_DESKTOP_TOKEN, fakePagesService } from "./testing/fake-pages.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

const owner = randomBytes(32).toString("base64url");
const CAPABILITY_KEY = randomBytes(16).toString("hex");
const realFetch = globalThis.fetch;
let stub: Awaited<ReturnType<typeof serveStub>>;
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

async function serveStub(localView = false) {
  let service!: ReturnType<typeof fakePagesService>;
  let hold: { committed: boolean; arrived: () => void; aborted: () => void; released: Promise<"send" | "drop"> } | null = null;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let gone = false;
    res.once("close", () => { if (!res.writableEnded) { gone = true; held?.aborted(); } });
    const held = req.method === "PUT" ? hold : null;
    if (held) hold = null;
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      if (held && !held.committed) {
        held.arrived();
        if (await held.released === "drop") { res.destroy(); return; }
        if (gone) return;
      }
      const answer = await service.fetch(new Request(`${url}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>,
        ...(body.length ? { body } : {}) })).catch(() => new Response("{}", { status: 404 }));
      if (held?.committed) {
        held.arrived();
        if (await held.released === "drop") { res.destroy(); return; }
        if (gone) return;
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no stub port");
  const url = `http://127.0.0.1:${address.port}`;
  service = fakePagesService({ admin: url, upload: url, ...(localView ? { view: url } : {}) });
  /** Keeps the next upload unanswered until `release`, the way a large upload is still in flight. */
  const holdUpload = (committed: boolean) => {
    let arrived!: () => void, aborted!: () => void, release!: (reply: "send" | "drop") => void;
    const upload = { arrived: new Promise<void>((resolve) => { arrived = resolve; }), aborted: new Promise<void>((resolve) => { aborted = resolve; }),
      release: () => release("send"), drop: () => release("drop") };
    hold = { committed, arrived, aborted, released: new Promise<"send" | "drop">((resolve) => { release = resolve; }) };
    return upload;
  };
  return { server, url, service, holdUpload };
}

beforeAll(async () => {
  stub = await serveStub();
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner, OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY,
    OMB_TEST_DESKTOP_PAGES_ACCESS: JSON.stringify({ url: `${stub.url}/api/cloud/pages/token`, token: FAKE_DESKTOP_TOKEN }) }, undefined, undefined, undefined, undefined, { scripted: true });
}, 90_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  stub?.server.close();
  await fixture?.close();
});

it("publishes a bot's page to a link shown inline, keeps the link and the card on a republish, and unpublishes it from the card", async () => {
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: fixture.info.url } }) as Promise<any>;
  const api = async (path: string, init: RequestInit = {}) => (await fetch(`${fixture.info.url}${path}`, { ...init, headers: { "content-type": "application/json" } })).json() as Promise<any>;
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const bot = (await cli("new-bot", "--name", "Publisher")).bot;
  const site = join(fixture.info.dataDir, "workspaces", bot.id, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"), "<!doctype html><h1>Bake sale</h1>");
  const turn = async (steps: Array<{ tool: string; arguments: unknown }>) => {
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps, reply: "Done." } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Make me a page for the bake sale and share it.");
    expect((await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status).toBe("settled");
    const lines = existsSync(`${planPath}.evidence.jsonl`) ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean) : [];
    const evidence = lines.map((line) => JSON.parse(line)).filter((entry: any) => entry.botId === bot.id).at(-1).evidence;
    return { tools: evidence[0].result.tools.map((tool: any) => tool.name) as string[],
      results: evidence.filter((entry: any) => entry.step).map((entry: any) => entry.response.result.content[0].text as string) };
  };

  const first = await turn([{ tool: "publish_page", arguments: { path: "site", title: "Bake sale" } }]);
  expect(first.tools).toEqual(expect.arrayContaining(["publish_page", "unpublish_page"]));
  const [pageId] = [...stub.service.pages.keys()];
  const url = `https://${pageId}.mausbot.page/`;
  expect(first.results[0]).toContain(`Published “Bake sale” at ${url}`);
  expect(stub.service.minted).toEqual([{ action: "create", caller: "desktop" }]);

  writeFileSync(join(site, "index.html"), "<!doctype html><h1>Bake sale, Saturday</h1>");
  const second = await turn([{ tool: "publish_page", arguments: { path: "site", title: "Bake sale" } }]);
  expect(second.results[0]).toContain(`Updated “Bake sale” at the same link: ${url}`);
  expect(stub.service.pages.get(pageId!)!.files.get("index.html")).toBe("<!doctype html><h1>Bake sale, Saturday</h1>");

  // The page shows in the chat as one inline card with its link; publishing the same folder again updates that card.
  const thread = await api(`/api/threads/${bot.activeTaskId}/messages?limit=50`);
  const cards = thread.messages.filter((message: any) => message.publishedPage);
  expect(cards.map((message: any) => [message.kind, message.text, message.publishedPage.state, message.publishedPage.url, message.app?.rev])).toEqual([
    ["app", "[App] Bake sale\nBake sale, Saturday", "live", url, 1]]);
  const doc = await api(`/api/threads/${bot.activeTaskId}/messages/${cards[0].id}/app`);
  expect(doc.srcdoc).toContain("<h1>Bake sale, Saturday</h1>");

  expect(await api(`/api/published-pages/${pageId}/unpublish`, { method: "POST", body: "{}" })).toMatchObject({ ok: true, card: { state: "unpublished" } });
  expect(stub.service.pages.size).toBe(0);
  const after = await api(`/api/threads/${bot.activeTaskId}/messages?limit=50`);
  expect(after.messages.filter((message: any) => message.publishedPage).map((message: any) => [message.kind, message.text, message.publishedPage.state]))
    .toEqual([["app", "[App] Bake sale\nBake sale, Saturday", "unpublished"]]);
}, 120_000);

it("keeps an owner-only page on this server, serves its stable link to the owner alone, opens it elsewhere only through a one-time code, and never asks the Worker", async () => {
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: fixture.info.url } }) as Promise<any>;
  const api = async (path: string, init: RequestInit = {}) => (await fetch(`${fixture.info.url}${path}`, { ...init, headers: { "content-type": "application/json" } })).json() as Promise<any>;
  const bot = (await cli("new-bot", "--name", "Private publisher")).bot;
  const site = join(fixture.info.dataDir, "workspaces", bot.id, "private-site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"), "<!doctype html><h1>Traffic</h1>");
  writeFileSync(join(site, "data.csv"), "day,hits\nmon,3\n");
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const before = { pages: stub.service.pages.size, mints: stub.service.minted.length };
  writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [{ tool: "publish_page", arguments: { path: "private-site", title: "Traffic", visibility: "owner" } }], reply: "Done." } }));
  await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Publish the traffic report for me only.");
  expect((await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status).toBe("settled");
  expect(stub.service.pages.size).toBe(before.pages);
  expect(stub.service.minted.length).toBe(before.mints);

  const thread = await api(`/api/threads/${bot.activeTaskId}/messages?limit=50`);
  const card = thread.messages.find((message: any) => message.publishedPage?.visibility === "owner")?.publishedPage;
  expect(card).toMatchObject({ state: "live", title: "Traffic" });
  const link = new URL(card.url);
  expect(link.pathname).toMatch(new RegExp(`^/api/published-pages/${card.pageId}/$`));

  // The owner's own request gets the page at its link; its files load from a token folder named only in its markup.
  const opened = await fetch(`${fixture.info.url}${link.pathname}`, { redirect: "manual" });
  expect(opened.status).toBe(200);
  expect(opened.headers.get("access-control-allow-origin")).toBeNull();
  const html = await opened.text();
  expect(html).toContain("<h1>Traffic</h1>");
  const folder = /<base href="([^"]+)">/.exec(html)![1]!;
  expect(folder).toMatch(/^\/api\/owner-page-files\/[A-Za-z0-9_-]{43}\/$/);
  const csv = await realFetch(new URL(`${folder}data.csv`, fixture.info.url), { headers: { origin: "null" } });
  expect(csv.status).toBe(200);
  expect(csv.headers.get("access-control-allow-origin")).toBe("null");
  expect(await csv.text()).toBe("day,hits\nmon,3\n");

  // A browser that is not signed in opens it through a one-time code, spent for a cookie scoped to the page.
  const { url: once } = await api(`/api/published-pages/${card.pageId}/open`, { method: "POST", body: "{}" });
  const spent = await realFetch(new URL(once), { redirect: "manual" });
  expect(spent.status).toBe(303);
  expect(spent.headers.get("location")).toBe(link.pathname);
  const cookie = spent.headers.get("set-cookie")!.split(";")[0]!;
  const browserHeaders = { "sec-fetch-site": "none", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
  expect((await realFetch(new URL(once), { redirect: "manual", headers: browserHeaders })).status, "a spent code opens nothing").not.toBe(200);
  const browser = await realFetch(new URL(link.pathname, fixture.info.url), { headers: { cookie, "sec-fetch-site": "none", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  expect(browser.status).toBe(200);
  expect(await browser.text()).toContain("<h1>Traffic</h1>");
  const stranger = await realFetch(new URL(link.pathname, fixture.info.url), { headers: { "sec-fetch-site": "none", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  expect(stranger.status).not.toBe(200);

  expect(await api(`/api/published-pages/${card.pageId}/unpublish`, { method: "POST", body: "{}" })).toMatchObject({ ok: true, card: { state: "unpublished", visibility: "owner" } });
  expect((await realFetch(new URL(`${folder}data.csv`, fixture.info.url))).status).toBe(404);
  expect((await realFetch(new URL(link.pathname, fixture.info.url), { headers: { cookie } })).status).not.toBe(200);
}, 120_000);

it.each([false, true])("keeps an Unpublish card when Stop aborts an upload whose Worker committed: %s", async (committed) => {
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: fixture.info.url } }) as Promise<any>;
  const api = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(`${fixture.info.url}${path}`, { ...init, headers: { "content-type": "application/json", ...init.headers } });
  const bot = (await cli("new-bot", "--name", "Stopped publisher")).bot;
  const site = join(fixture.info.dataDir, "workspaces", bot.id, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"), "<!doctype html><h1>Draft</h1>");
  const minted = await api("/api/testing/internal-capability", { method: "POST", headers: { "x-openmausbot-test-capability": CAPABILITY_KEY },
    body: JSON.stringify({ botId: bot.id, threadId: bot.activeTaskId }) });
  const { token } = await minted.json() as { token: string };
  const pagesBefore = stub.service.pages.size;
  const upload = stub.holdUpload(committed);

  const published = api("/api/internal/pages/publish", { method: "POST", headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ path: "site", title: "Draft" }) });
  await upload.arrived;
  const storePath = join(fixture.info.dataDir, "published-pages.json");
  const records = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")).pages : [];
  const record = records.find((page: any) => page.botId === bot.id);
  expect(stub.service.pages.size).toBe(pagesBefore + Number(committed));
  expect((await api(`/api/bots/${bot.id}/interrupt`, { method: "POST", body: JSON.stringify({ threadId: bot.activeTaskId }) })).status).toBe(200);
  const outcome = await Promise.race([upload.aborted.then(() => "aborted"), new Promise((resolve) => setTimeout(resolve, 2_000, "still uploading"))]);
  upload.release();

  expect(outcome).toBe("aborted");
  expect((await published).status).not.toBe(200);
  expect(record).toMatchObject({ uncertain: true, title: "Draft" });
  expect(stub.service.pages.size).toBe(pagesBefore + Number(committed));
  const thread = await (await api(`/api/threads/${bot.activeTaskId}/messages?limit=50`)).json() as any;
  const cards = thread.messages.filter((message: any) => message.publishedPage);
  expect(cards).toHaveLength(1);
  expect(cards[0].publishedPage).toMatchObject({ state: "live", pageId: record.pageId, uncertain: true });
  expect(await (await api(`/api/published-pages/${record.pageId}/unpublish`, { method: "POST", body: "{}" })).json())
    .toMatchObject({ ok: true, card: { state: "unpublished" } });
  expect(stub.service.pages.size).toBe(pagesBefore);
  const after = await (await api(`/api/threads/${bot.activeTaskId}/messages?limit=50`)).json() as any;
  expect(after.messages.find((message: any) => message.id === cards[0].id).publishedPage.state).toBe("unpublished");
  expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "published-pages.json"), "utf8")).pages.some((page: any) => page.pageId === record.pageId)).toBe(false);
}, 60_000);

it("recovers a committed report after the upload response is lost and the server restarts, with only one upload", async () => {
  const reportService = await serveStub(true);
  const restartable = await launchRestartableServer({ scripted: true, env: { ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner,
    OMB_TEST_DESKTOP_PAGES_ACCESS: JSON.stringify({ url: `${reportService.url}/api/cloud/pages/token`, token: FAKE_DESKTOP_TOKEN }) } }).catch((error: unknown) => {
    reportService.server.close();
    throw error;
  });
  const cli = (...args: string[]) => runControlOmb([...args, "--url", restartable.url]);
  const upload = reportService.holdUpload(true);
  try {
    const { bot } = await cli("new-bot", "--name", "Report publisher") as { bot: { id: string; activeTaskId: string } };
    const source = join(restartable.dataDir, "workspaces", bot.id, "report.html");
    mkdirSync(join(source, ".."), { recursive: true });
    const html = "<!doctype html><h1>Release check report</h1><p>2 checks passed.</p>";
    writeFileSync(source, html);
    const ready = join(restartable.dataDir, "publish-response-lost");
    const stopBeforeSettlement = join(restartable.dataDir, "finish-first-attempt");
    const tool = { tool: "publish_page", arguments: { path: "report.html", title: "Release check report" } };
    writeFileSync(restartable.planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "retry", match: ["restarted while your previous turn"], steps: [{ ...tool, capture: { result: "(Confirmed [^\\n]+)" } }], reply: "{{result}}" },
      { key: "first", match: ["PUBLISH-RELEASE-REPORT"], steps: [{ ...tool, expectError: true }], readyFile: ready, gateFile: stopBeforeSettlement, reply: "Interrupted." },
    ] } }));
    const readAssignment = () => {
      const db = new DatabaseSync(join(restartable.dataDir, "runtime.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(({ json }) => JSON.parse(json))
          .find((row) => row.assignee.botId === bot.id);
      } finally { db.close(); }
    };

    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "PUBLISH-RELEASE-REPORT: publish the completed report.");
    await expect.poll(() => reportService.service.uploads.length, { timeout: 30_000 }).toBe(1);
    await upload.arrived;
    const [pageId] = reportService.service.uploads;
    const savedPages = () => new PublishedPagesStore(join(restartable.dataDir, "published-pages.json"));
    expect(savedPages().get(pageId!)).toMatchObject({ uncertain: true, pendingCreate: { digest: expect.any(String) } });
    upload.drop();
    await expect.poll(() => existsSync(ready), { timeout: 20_000 }).toBe(true);
    const first = readAssignment();
    expect(first).toMatchObject({ status: "running", executions: 1 });

    await restartable.stop();
    await restartable.start();
    await expect.poll(() => readAssignment()?.status, { timeout: 35_000 }).toBe("completed");
    expect(readAssignment()).toMatchObject({ id: first.id, executions: 2, restarts: 1, result: expect.stringContaining("is already published") });
    expect(reportService.service.views).toEqual([pageId]);
    expect(reportService.service.uploads).toEqual([pageId]);
    expect([...reportService.service.pages.keys()]).toEqual([pageId]);
    expect(reportService.service.pages.get(pageId!)?.files.get("index.html")).toBe(html);
    expect(savedPages().get(pageId!)?.uncertain).toBeUndefined();
  } finally {
    upload.release();
    await restartable.close();
    reportService.server.closeAllConnections();
    reportService.server.close();
  }
}, hostTimeout(120_000));
