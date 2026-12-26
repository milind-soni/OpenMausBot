// agent_browser_script on the pinned agent-browser and its Chrome: a form filled, submitted and read in one call
// through the router, against the same steps as single calls; the page view a script answers with; and a person
// taking the browser mid-script. Runs when agent-browser resolves (tools directory, OMB_AGENT_BROWSER_PATH or PATH) or
// OMB_UI_E2E=1 asks for the download; otherwise skipped.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentBrowserIntegration, closeBrowserSession, prepareBrowserSessionState, resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { relayCommand } from "../../server/browser-relay.ts";
import { BROWSER_CONTROL_REFUSAL, BrowserRuntime, browserRuntimeEnv, type BrowserSpawnSpec } from "../../server/browser-runtime.ts";
import { FixtureServer } from "../../server/browser/cdp/testing/fixtures.ts";
import { openGate, type EgressGate } from "../../server/browser/egress/gate.ts";
import { refusalFor } from "../../server/browser/egress/policy.ts";
import { RuntimeRouter, type ChromeEngine } from "../../server/browser/engines.ts";
import { SCRIPT_TOOL } from "../../server/browser/script-tool.ts";
import { formScript, pagingScript, scriptFixtures, SINGLE_CALLS } from "../../server/browser/testing/script-pages.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { ensureUiBrowser, UI_TOOLS_DIR } from "./control-omb-ui.ts";

const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) {
  console.log(`skipping browser script e2e: no agent-browser binary resolves (looked in ${UI_TOOLS_DIR}, OMB_AGENT_BROWSER_PATH and PATH); set OMB_UI_E2E=1 to install the pinned release`);
}
const run = enabled ? it : it.skip;
const posix = process.platform !== "win32";

type Answer = { content: Array<{ type: string; text?: string }>; isError?: boolean };

describe("a browser script on agent-browser and its Chrome", () => {
  let fx: FixtureServer;
  let home = "";
  let sockets = "";
  let spec: BrowserSpawnSpec;
  let runtime: BrowserRuntime;
  let router: RuntimeRouter;
  let gate: EgressGate | undefined;
  const session = `omb-script-${randomBytes(3).toString("hex")}`;

  beforeAll(async () => {
    if (!enabled) return;
    const browser = await ensureUiBrowser(process.env, () => {}, UI_TOOLS_DIR);
    fx = await FixtureServer.start();
    scriptFixtures(fx);
    home = mkdtempSync(join(tmpdir(), "omb-script-e2e-"));
    // Unix socket paths must stay short (macOS temp paths are long).
    sockets = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-sc-"));
    mkdirSync(join(home, "tmp"), { recursive: true });
    // Chrome on Windows opens no debugging port under a home without this folder.
    if (!posix) mkdirSync(join(home, "AppData", "Local"), { recursive: true });
    // Desktop rules: the fixture pages are a local dev server.
    gate = await openGate({ decide: (destination, addresses) => refusalFor(destination, addresses, {
      host: "desktop", ownPort: () => false, botPort: async () => false, localNetwork: true, allowed: () => false,
    }) });
    const integration = agentBrowserIntegration({
      binaryPath: browser.binary, session, encryptionKey: randomBytes(32).toString("hex"), persistent: false, egressPort: gate.port,
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...(browser.chrome ? { AGENT_BROWSER_EXECUTABLE_PATH: browser.chrome } : {}) },
    });
    spec = { ...integration, env: { ...integration.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, "tmp"), AGENT_BROWSER_SOCKET_DIR: sockets } };
    await prepareBrowserSessionState(browser.binary, session, { env: spec.env, persistent: false });
    runtime = new BrowserRuntime({
      relayCommand: (value, name, command, timeoutMs) => relayCommand(value, name, command, timeoutMs),
      closeBrowser: (name, value) => closeBrowserSession(value.command, browserRuntimeEnv({ ...value.env, AGENT_BROWSER_SESSION: name })),
    });
    // The router over the real runtime: the script tool lives there, above both engines.
    router = new RuntimeRouter(runtime, {} as ChromeEngine);
  }, 600_000);

  afterAll(async () => {
    if (!enabled) return;
    if (spec) await closeBrowserSession(spec.command, browserRuntimeEnv({ ...spec.env, AGENT_BROWSER_SESSION: session })).catch(() => false);
    await runtime?.closeAll();
    await fx?.close();
    await gate?.close();
    if (home) await removeTempDir(home);
    if (sockets) await removeTempDir(sockets);
  }, 60_000);

  const call = (name: string, args: Record<string, unknown> = {}) => router.agentRpc(session, spec, "tools/call", { name, arguments: args }) as Promise<Answer>;
  const textOf = (answer: Answer) => answer.content.map((part) => part.text ?? "").join("\n");

  run("lists the script tool with agent-browser's own tools", async () => {
    const listed = await router.agentRpc(session, spec, "tools/list", {}) as { tools: Array<{ name: string; description: string }> };
    const names = listed.tools.map((tool) => tool.name);
    expect(names.indexOf(SCRIPT_TOOL)).toBe(names.indexOf("agent_browser_snapshot") + 1);
    expect(names.filter((name) => name === SCRIPT_TOOL)).toHaveLength(1);
    // A second listing is served from the list agent-browser's sessions share, which the first did not change.
    const again = await router.agentRpc(session, spec, "tools/list", {}) as { tools: Array<{ name: string }> };
    expect(again.tools.map((tool) => tool.name)).toEqual(names);
  }, 120_000);

  run("fills a form, submits it and reads the result in one call, and answers with the new page's refs", async () => {
    // Full Chrome headless on macOS sometimes stalls on a fresh browser's first page; take it here, before the timings.
    await call("agent_browser_open", { url: fx.url("/article") });
    await call("agent_browser_open", { url: "about:blank" });

    const started = performance.now();
    const answer = await call(SCRIPT_TOOL, { script: formScript(fx.url("/form")) });
    const scriptMs = performance.now() - started;
    const text = textOf(answer);
    expect(answer.isError, text).toBeUndefined();
    expect(answer.content).toHaveLength(1);
    expect(text.split("\n")[0]).toBe(`Returned: {"who":"Ada / ada@example.com / pro / on","title":"Done"}`);
    expect(text).toMatch(/Steps: 8 ran in \d+ms\./u);
    expect(text).toMatch(/Page now:\nPage at http:\/\/127\.0\.0\.1:\d+\/done\?[^\n]*\n- heading "Welcome" \[level=1, ref=e\d+\]\n- button "Continue" \[ref=e\d+\]/u);
    // The refs it answered with are current: the next call acts on one without a snapshot.
    const ref = /button "Continue" \[ref=(e\d+)\]/u.exec(text)![1]!;
    expect(textOf(await call("agent_browser_click", { selector: `@${ref}` }))).toContain("continued");

    // The same task as the calls a bot makes today, one model step each.
    await call("agent_browser_open", { url: "about:blank" });
    const singleStarted = performance.now();
    let chars = 0;
    for (const [name, args] of SINGLE_CALLS.agentBrowser(fx.url("/form"))) {
      const result = await call(name, args);
      expect(result.isError, `${name}: ${textOf(result)}`).not.toBe(true);
      chars += textOf(result).length;
    }
    const singleMs = performance.now() - singleStarted;
    console.log(`[script e2e] agent-browser: one script ${Math.round(scriptMs)}ms and ${text.length} chars in 1 call; ${SINGLE_CALLS.agentBrowser("").length} single calls ${Math.round(singleMs)}ms and ${chars} chars`);
  }, 180_000);

  run("takes refs and selectors, catches a failed step, and reads values back", async () => {
    await call("agent_browser_open", { url: fx.url("/form") });
    const answer = await call(SCRIPT_TOOL, { script: `
      const tree = await page.snapshot();
      const name = /textbox "Name" \\[ref=(e\\d+)\\]/.exec(tree)[1];
      await page.fill(name, "Grace", { submit: false });
      await page.type("@" + /textbox "Email" \\[ref=(e\\d+)\\]/.exec(tree)[1], "grace@example.com");
      let missing = "";
      try { await page.click("#nothing-here"); } catch (error) { missing = error.message; }
      await page.check("#terms"); await page.check("#terms", false);
      await page.hover("#go");
      await page.scroll({ dy: 50 });
      await page.wait({ text: "Sign up", target: "#go", load: "load", ms: 10, timeoutMs: 3000 });
      return { missing, values: await page.eval("[document.querySelector('#name').value, document.querySelector('#email').value, document.querySelector('#terms').checked]"), url: await page.url(), heading: await page.text("h1"), tabs: (await page.tabs()).length };` });
    const text = textOf(answer);
    expect(answer.isError, text).toBeUndefined();
    const returned = JSON.parse(text.split("\n")[0]!.replace("Returned: ", "")) as { missing: string; values: unknown[]; url: string; heading: string; tabs: number };
    expect(returned.missing).toContain("Element not found: #nothing-here");
    expect(returned.values).toEqual(["Grace", "grace@example.com", false]);
    expect(returned.url).toBe(fx.url("/form"));
    expect(returned.heading).toBe("Sign up");
    expect(returned.tabs).toBeGreaterThanOrEqual(1);
    expect(text).toContain("failed and caught: 4 click");
  }, 120_000);

  run("answers with only what a bot can act on: a text-heavy page's view is a fraction of its whole tree", async () => {
    await call("agent_browser_open", { url: fx.url("/article") });
    const whole = textOf(await call("agent_browser_snapshot", { interactive: false }));
    const answer = textOf(await call(SCRIPT_TOOL, { script: `const moved = await page.scroll({ dy: 200 });` }));
    const view = answer.slice(answer.indexOf("Page now:\n") + "Page now:\n".length);
    console.log(`[script e2e] agent-browser: whole tree ${Buffer.byteLength(whole)} bytes, page view ${Buffer.byteLength(view)} bytes (${Math.round(100 - (100 * Buffer.byteLength(view)) / Buffer.byteLength(whole))}% smaller)`);
    expect(view).toMatch(/link "Reference 5" \[ref=e\d+\]/u);
    expect(view).not.toContain("StaticText");
    expect(Buffer.byteLength(view)).toBeLessThan(Buffer.byteLength(whole) / 2);
  }, 120_000);

  run("pages through a table by a link's text, and an action returns once the page it opened has loaded", async () => {
    await call("agent_browser_open", { url: "about:blank" });
    // agent-browser reads neither text= nor :has-text(): the script tool hands it the XPath they name.
    const answer = await call(SCRIPT_TOOL, { script: pagingScript(fx.url("/rows"), fx.url("/slow-start"), "a:has-text('Slow')") });
    const text = textOf(answer);
    expect(answer.isError, text).toBeUndefined();
    const returned = JSON.parse(text.split("\n")[0]!.replace("Returned: ", "")) as Record<string, string>;
    // The hidden Next link before the real one is passed over.
    expect(returned.row).toMatch(/^Grace Hopper\s+ID-30$/u);
    expect(returned.heading).toBe("People, page 3");
    // The click came back after the slow page's image had loaded, not at its first paint.
    expect(returned).toMatchObject({ url: fx.url("/slow-page"), ready: "complete", slow: "Slow page" });
    // A selector it cannot read is refused before it reaches the browser, with what to write instead.
    const refused = textOf(await call(SCRIPT_TOOL, { script: `await page.click("role=link[name=Next]");`, view: false }));
    expect(refused).toContain("Step 1 (click) failed: The selector role=link[name=Next] is not one this browser reads. Write a ref (e12), CSS, or text=Label");
  }, 120_000);

  run("answers a script that returned what it was for on a large page with only the top of that page, without the runtime's banner", async () => {
    const opened = textOf(await call("agent_browser_open", { url: fx.url("/big") }));
    // The page is larger than one answer, so the runtime cut its tree.
    expect(opened).toContain("TRUNCATED by OpenMausBot");
    const answer = textOf(await call(SCRIPT_TOOL, { script: `await page.scroll({ dy: 100 });\nreturn { title: await page.title() };` }));
    console.log(`[script e2e] agent-browser: big page, script answer ${Buffer.byteLength(answer)} bytes`);
    expect(answer.split("\n")[0]).toBe(`Returned: {"title":"Big"}`);
    expect(answer).toMatch(/Page now:\nPage at http:\/\/127\.0\.0\.1:\d+\/big\n- heading "Big" \[level=1, ref=e\d+\]\n- link "Footnote link number 0" \[ref=e\d+\]/u);
    expect(answer).not.toContain("TRUNCATED");
    expect(answer).not.toContain("For a snapshot, pass selector");
    expect(Buffer.byteLength(answer)).toBeLessThan(2_400);
    const bare = textOf(await call(SCRIPT_TOOL, { script: `await page.scroll({ dy: 100 });\nreturn 1;`, view: false }));
    expect(bare).toMatch(/^Returned: 1\nSteps: 1 ran in \d+ms\.$/u);
  }, 120_000);

  run("stops when a person takes the browser mid-script and says which steps ran", async () => {
    await call("agent_browser_open", { url: fx.url("/form") });
    const running = call(SCRIPT_TOOL, { script: `await page.fill("#name", "Ada");\nawait sleep(1500);\ntry { await page.fill("#email", "ada@example.com"); } catch {}\nawait page.click("#go");\nreturn "submitted";` });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await runtime.take(session, "local-owner");
    const answer = await running;
    const text = textOf(answer);
    expect(answer.isError).toBe(true);
    expect(text).toContain("A person took control of the browser, so the script stopped.");
    expect(text).toMatch(/Steps: 1 fill \d+ms, 2 fill \d+ms \(failed\)\./u);
    // agent-browser refuses every call while the person holds it, the read of the page too.
    expect(text).not.toContain("Page now:");
    await expect(call("agent_browser_get_url")).rejects.toThrow(BROWSER_CONTROL_REFUSAL);
    runtime.release(session, "local-owner");
    expect(textOf(await call("agent_browser_get_url"))).toBe(fx.url("/form"));
  }, 120_000);
});
