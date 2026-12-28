import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { BrowserService } from "../service.ts";
import { FakeBackend, FakeChrome, type FakeDocument } from "../testing/fake-chrome.ts";
import type { ViewerOutput } from "./core.ts";
import type { CdpPage } from "../cdp/page.ts";
import { answerPick, pagePickOf, PICK_LIMITS } from "./pick.ts";

const folders: string[] = [];
const services: BrowserService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.closeAll())); });
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

const PAGE: FakeDocument = { title: "Sign in", text: "hello", elements: [{ role: "button", name: "Sign in", selector: "#go", box: [100, 200, 80, 30] }] };

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-pick-"));
  folders.push(dataDir);
  const backend = new FakeBackend(() => new FakeChrome({ documents: () => ({ ...PAGE, elements: PAGE.elements.map((element) => ({ ...element })) }) }));
  const service = new BrowserService({ dataDir, backend: () => backend, maxRunning: 4, idleMs: () => 600_000, takeoverMs: 200 });
  services.push(service);
  const target = { session: "bot-a", key: "bot:a" };
  await service.agentRpc(target, "tools/call", { name: "agent_browser_open", arguments: { url: "https://example.com/" } });
  const watch = async (owner: string, person = owner) => {
    const outputs: ViewerOutput[] = [];
    const viewer = await service.attachViewer(target, { owner, person, canOperate: true, maxWidth: 1600, maxHeight: 1000, pace: "hi" }, (output) => {
      outputs.push(output);
      if (output.type === "frame") output.ack();
    });
    return { viewer, outputs };
  };
  return { service, target, watch };
}

const picked = (outputs: ViewerOutput[]) => outputs.filter((output): output is Extract<ViewerOutput, { type: "picked" }> => output.type === "picked");
const controller = (outputs: ViewerOutput[]) => outputs.filter((output): output is Extract<ViewerOutput, { type: "control" }> => output.type === "control").at(-1)?.controller;

describe("pointing at the bot's page", () => {
  it("answers the element under a point without taking the browser, so the bot keeps working", async () => {
    const { watch } = await setup();
    const { viewer, outputs } = await watch("local-owner");
    await viewer.input({ type: "pick", id: "p1", x: 120, y: 210, element: true });
    expect(picked(outputs)).toEqual([{ type: "picked", id: "p1", pick: {
      pageUrl: "https://example.com/", title: "Sign in", viewport: expect.objectContaining({ width: expect.any(Number) }), scroll: { x: 0, y: 600 },
      element: { tag: "div", role: "button", text: "Sign in", selector: "#go", html: "<div aria-label=\"Sign in\">", rect: { x: 100, y: 200, width: 80, height: 30 } },
    } }]);
    expect(controller(outputs)).not.toBe("you");
  });

  it("answers only which page and view for a marked area, and nothing to a view another person's hold hides", async () => {
    const { watch } = await setup();
    const mine = await watch("session-a", "person-a");
    await mine.viewer.input({ type: "pick", id: "area", x: 5, y: 5, element: false });
    expect(picked(mine.outputs)[0]?.pick).toMatchObject({ pageUrl: "https://example.com/", element: null });
    const theirs = await watch("session-b", "person-b");
    await theirs.viewer.input({ type: "takeControl" });
    await mine.viewer.input({ type: "pick", id: "hidden", x: 120, y: 210, element: true });
    expect(picked(mine.outputs).map((output) => output.id)).toEqual(["area"]);
  });

  it("sends nothing when another person's hold hides the view while the page is read", async () => {
    let held = false;
    const answer = { pageUrl: "https://example.com/", title: "Sign in", viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 0 }, element: null };
    const frames = { mainFrameId: "main", inWorld: async () => { held = true; return { result: { type: "object", value: answer } }; } };
    const pushed: unknown[] = [];
    const viewer = { tab: { page: { frames } as unknown as CdpPage }, push: (output: unknown) => pushed.push(output) };
    await answerPick(viewer, { id: "late", x: 1, y: 1, element: false }, () => held);
    expect(held).toBe(true);
    expect(pushed).toEqual([]);
  });
});

describe("the page's answer", () => {
  it("is clipped and checked field by field, since the page wrote it", () => {
    const pick = pagePickOf({
      pageUrl: "https://example.com/\u0000x", title: "t".repeat(500), viewport: { width: 800, height: "tall" }, scroll: { x: Number.NaN, y: 10 },
      element: { tag: "BUTTON", role: "Bad Role!", text: "a\n\nb", selector: "", html: "<b>".repeat(400), rect: { x: 1, y: 2, width: -5, height: 4 } },
    });
    expect(pick).toEqual({
      pageUrl: "https://example.com/ x", title: `${"t".repeat(PICK_LIMITS.title - 1)}…`, viewport: { width: 800, height: 0 }, scroll: { x: 0, y: 10 },
      element: { tag: "button", role: "", text: "a b", selector: "button", html: expect.stringMatching(/…$/), rect: { x: 1, y: 2, width: 0, height: 4 } },
    });
    expect(Array.from(pick!.element!.html)).toHaveLength(PICK_LIMITS.html);
    expect(pagePickOf({ pageUrl: "x", element: { tag: "<script>" } })?.element).toBeNull();
    expect(pagePickOf("nope")).toBeNull();
  });
});
