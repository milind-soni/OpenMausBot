// agent_browser_script on OpenMausBot's own Chrome driver and a real Chrome: a form filled, submitted and read in one
// call through the router, against the same steps as single calls; the page view a script answers with; and a person
// taking the browser mid-script. Runs when OMB_CDP_CHROME names a Chrome (or OMB_CDP_E2E=1); otherwise skipped.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BrowserRuntime, BrowserSpawnSpec } from "../browser-runtime.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { FixtureServer } from "./cdp/testing/fixtures.ts";
import { CHROME } from "./cdp/testing/real-chrome.ts";
import { CHROME_ENGINE, RuntimeRouter, type ChromeEngine } from "./engines.ts";
import { SCRIPT_TOOL } from "./script-tool.ts";
import { formScript, pagingScript, scriptFixtures, SINGLE_CALLS } from "./testing/script-pages.ts";
import { startService, type RealService } from "./testing/real-service.ts";

const suite = CHROME ? describe : describe.skip;

type Answer = { content: Array<{ type: string; text?: string }>; isError?: boolean };

suite("a browser script on the Chrome engine and real Chrome", () => {
  let fx: FixtureServer;
  let real: RealService;
  let router: RuntimeRouter;
  let bots = 0;

  beforeAll(async () => {
    fx = await FixtureServer.start();
    scriptFixtures(fx);
    real = await startService();
    // The router over the real service: the script tool lives there, above both engines.
    router = new RuntimeRouter({} as BrowserRuntime, { service: real.service, current: () => true } as unknown as ChromeEngine);
  }, hostTimeout(240_000));

  afterAll(async () => {
    await real?.close();
    await fx?.close();
  });

  const bot = () => {
    const session = `script-${++bots}`;
    const spec: BrowserSpawnSpec = { command: CHROME_ENGINE, args: [`bot:${session}`], env: {} };
    const call = (name: string, args: Record<string, unknown> = {}) => router.agentRpc(session, spec, "tools/call", { name, arguments: args }) as Promise<Answer>;
    return { session, spec, call, target: { session, key: `bot:${session}` } };
  };
  const textOf = (answer: Answer) => answer.content.map((part) => part.text ?? "").join("\n");

  it("lists the script tool with the Chrome engine's own tools", async () => {
    const { session, spec } = bot();
    const listed = await router.agentRpc(session, spec, "tools/list", {}) as { tools: Array<{ name: string }> };
    expect(listed.tools.map((tool) => tool.name).slice(0, 5)).toContain(SCRIPT_TOOL);
    expect(listed.tools.filter((tool) => tool.name === SCRIPT_TOOL)).toHaveLength(1);
  });

  it("fills a form, submits it and reads the result in one call, and answers with the new page's refs", async () => {
    const warm = bot();
    await warm.call("agent_browser_open", { url: fx.url("/article") });

    const scripted = bot();
    await scripted.call("agent_browser_open", { url: "about:blank" });
    const started = performance.now();
    const answer = await scripted.call(SCRIPT_TOOL, { script: formScript(fx.url("/form")) });
    const scriptMs = performance.now() - started;
    const text = textOf(answer);
    expect(answer.isError, text).toBeUndefined();
    expect(answer.content).toHaveLength(1);
    expect(text.split("\n")[0]).toBe(`Returned: {"who":"Ada / ada@example.com / pro / on","title":"Done"}`);
    expect(text).toMatch(/Steps: 8 ran in \d+ms\./u);
    expect(text).toMatch(/Page now:\nPage t1: "Done" at http:\/\/127\.0\.0\.1:\d+\/done\?[^\n]*\n- heading "Welcome" \[level=1\]\n- button "Continue" \[ref=e\d+\]/u);
    // The refs it answered with are current: the next call acts on one without a snapshot.
    const ref = /button "Continue" \[ref=(e\d+)\]/u.exec(text)![1]!;
    expect(textOf(await scripted.call("agent_browser_click", { ref }))).toContain("continued");

    // The same task as the calls a bot makes today, one model step each.
    const single = bot();
    await single.call("agent_browser_open", { url: "about:blank" });
    const singleStarted = performance.now();
    let chars = 0;
    for (const [name, args] of SINGLE_CALLS.chrome(fx.url("/form"))) {
      const result = await single.call(name, args);
      expect(result.isError, `${name}: ${textOf(result)}`).toBeUndefined();
      chars += textOf(result).length;
    }
    const singleMs = performance.now() - singleStarted;
    console.log(`[script e2e] chrome engine: one script ${Math.round(scriptMs)}ms and ${text.length} chars in 1 call; ${SINGLE_CALLS.chrome("").length} single calls ${Math.round(singleMs)}ms and ${chars} chars`);
  }, hostTimeout(120_000));

  it("answers with only what a bot can act on: a text-heavy page's view is a fraction of its snapshot", async () => {
    const { call } = bot();
    const full = textOf(await call("agent_browser_open", { url: fx.url("/article") }));
    const snapshot = textOf(await call("agent_browser_snapshot"));
    const answer = textOf(await call(SCRIPT_TOOL, { script: `const moved = await page.scroll({ dy: 200 });` }));
    const view = answer.slice(answer.indexOf("Page now:\n") + "Page now:\n".length);
    console.log(`[script e2e] chrome engine: snapshot ${Buffer.byteLength(snapshot)} bytes, page view ${Buffer.byteLength(view)} bytes (${Math.round(100 - (100 * Buffer.byteLength(view)) / Buffer.byteLength(snapshot))}% smaller)`);
    expect(full).toContain("paragraph");
    expect(view).toContain(`- heading "Section 3"`);
    expect(view).toMatch(/link "Reference 5" \[ref=e\d+\]/u);
    expect(view).not.toContain("paragraph");
    expect(Buffer.byteLength(view)).toBeLessThan(Buffer.byteLength(snapshot) / 2);
  }, hostTimeout(60_000));

  it("pages through a table by a link's text, and an action returns once the page it opened has loaded", async () => {
    const { call } = bot();
    await call("agent_browser_open", { url: "about:blank" });
    const answer = await call(SCRIPT_TOOL, { script: pagingScript(fx.url("/rows"), fx.url("/slow-start")) });
    const text = textOf(answer);
    expect(answer.isError, text).toBeUndefined();
    const returned = JSON.parse(text.split("\n")[0]!.replace("Returned: ", "")) as Record<string, string>;
    // The hidden Next link before the real one is passed over.
    expect(returned.row).toMatch(/^Grace Hopper\s+ID-30$/u);
    expect(returned.heading).toBe("People, page 3");
    // The click came back after the slow page's image had loaded, not at its first paint.
    expect(returned).toMatchObject({ url: fx.url("/slow-page"), ready: "complete", slow: "Slow page" });
  }, hostTimeout(60_000));

  it("answers a script that returned what it was for on a large page with only the top of that page", async () => {
    const { call } = bot();
    await call("agent_browser_open", { url: fx.url("/big") });
    const answer = textOf(await call(SCRIPT_TOOL, { script: `await page.scroll({ dy: 100 });\nreturn { title: await page.title() };` }));
    console.log(`[script e2e] chrome engine: big page, script answer ${Buffer.byteLength(answer)} bytes`);
    expect(answer.split("\n")[0]).toBe(`Returned: {"title":"Big"}`);
    expect(answer).toMatch(/link "Footnote link number 0" \[ref=e\d+\]/u);
    expect(answer).not.toContain("TRUNCATED");
    expect(Buffer.byteLength(answer)).toBeLessThan(2_400);
    const bare = textOf(await call(SCRIPT_TOOL, { script: `await page.scroll({ dy: 100 });\nreturn 1;`, view: false }));
    expect(bare).toMatch(/^Returned: 1\nSteps: 1 ran in \d+ms\.$/u);
  }, hostTimeout(60_000));

  it("stops when a person takes the browser mid-script, says which steps ran, and still shows the page", async () => {
    const { call, target } = bot();
    await call("agent_browser_open", { url: fx.url("/form") });
    const viewer = await real.service.attachViewer(target, { owner: "local-owner", canOperate: true, maxWidth: 1280, maxHeight: 800 }, (output) => {
      if (output.type === "frame") output.ack();
    });
    const running = call(SCRIPT_TOOL, { script: `await page.fill("#name", "Ada");\nawait sleep(1500);\ntry { await page.fill("#email", "ada@example.com"); } catch {}\nawait page.click("#go");\nreturn "submitted";` });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await viewer.input({ type: "takeControl" });
    const answer = await running;
    const text = textOf(answer);
    expect(answer.isError).toBe(true);
    expect(text).toContain("A person took control of the browser, so the script stopped.");
    expect(text).toMatch(/Steps: 1 fill \d+ms, 2 fill \d+ms \(failed\)\./u);
    expect(text).toContain("Page now:\nPage t1: \"Sign up\"");
    expect(await real.peek<string>(target, "location.pathname")).toBe("/form");
    expect(await real.peek<string>(target, "document.querySelector('#email').value")).toBe("");
    await viewer.input({ type: "releaseControl" });
    await viewer.close();
  }, hostTimeout(60_000));
});
