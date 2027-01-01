// agent_browser_script on the pinned agent-browser and its Chrome: a form filled, submitted and read in one call
// through the router, against the same steps as single calls; the page view a script answers with; and a person
// taking the browser mid-script. Runs when agent-browser resolves (tools directory, OMB_AGENT_BROWSER_PATH or PATH) or
// OMB_UI_E2E=1 asks for the download; otherwise skipped.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { relayCommand } from "../../server/browser-relay.ts";
import { BROWSER_CONTROL_REFUSAL, BrowserRuntime } from "../../server/browser-runtime.ts";
import { BrowserSteps } from "../../server/browser-steps.ts";
import { recoverDocument, type AgentCommand } from "../../server/browser/agent-tab.ts";
import { CdpSession } from "../../server/browser/cdp/connection.ts";
import { DriverError } from "../../server/browser/cdp/errors.ts";
import { SCRIPT_TOOL } from "../../server/browser/script-tool.ts";
import { formScript, pagingScript, scriptFixtures, SINGLE_CALLS } from "../../server/browser/testing/script-pages.ts";
import { startAgentBrowserFixture, textOf } from "./agent-browser-fixture.ts";
import { UI_TOOLS_DIR } from "./control-omb-ui.ts";

const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) {
  console.log(`skipping browser script e2e: no agent-browser binary resolves (looked in ${UI_TOOLS_DIR}, OMB_AGENT_BROWSER_PATH and PATH); set OMB_UI_E2E=1 to install the pinned release`);
}
const run = enabled ? it : it.skip;

describe("a browser script on agent-browser and its Chrome", () => {
  type Fixture = Awaited<ReturnType<typeof startAgentBrowserFixture>>;
  let fixture: Fixture;
  let fx: Fixture["fx"];
  let call: Fixture["call"];

  beforeAll(async () => {
    if (!enabled) return;
    fixture = await startAgentBrowserFixture();
    ({ fx, call } = fixture);
    scriptFixtures(fx);
    const first = await call("agent_browser_open", { url: fx.page("/ready", "<title>Ready</title>") });
    if (first.isError) throw new Error(textOf(first));
  }, 600_000);

  afterAll(async () => { await fixture?.close(); }, 60_000);

  run("lists the script tool with agent-browser's own tools", async () => {
    const { router, session, spec } = fixture;
    const listed = await router.agentRpc(session, spec, "tools/list", {}) as { tools: Array<{ name: string; description: string }> };
    const names = listed.tools.map((tool) => tool.name);
    expect(names.indexOf(SCRIPT_TOOL)).toBe(names.indexOf("agent_browser_snapshot") + 1);
    expect(names.filter((name) => name === SCRIPT_TOOL)).toHaveLength(1);
    // A second listing is served from the list agent-browser's sessions share, which the first did not change.
    const again = await router.agentRpc(session, spec, "tools/list", {}) as { tools: Array<{ name: string }> };
    expect(again.tools.map((tool) => tool.name)).toEqual(names);
  }, 120_000);

  run("opens a large page once and can use the initial ref for a button named on load", async () => {
    fx.route("/icon.svg", { type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>', delayMs: 200 });
    const products = Array.from({ length: 1_100 }, (_, index) => `<button>Product number ${index}</button>`).join("");
    const url = fx.page("/catalog", `<!doctype html><title>Catalog</title>
      <button onclick="document.title='Other'">Cancel</button>
      <button id="next" onclick="if (event.isTrusted) document.title='Next page'">Pending</button>
      <img src="/icon.svg">
      <script>addEventListener("load", () => document.getElementById("next").textContent = "Continue")</script>
      ${products}`);
    const opened = await call("agent_browser_open", { url });
    expect(opened.isError, textOf(opened)).not.toBe(true);
    const ref = /button "Continue" \[ref=(e\d+)\]/u.exec(textOf(opened))?.[1];
    expect(ref).toBeTruthy();
    const clicked = await call("agent_browser_click", { selector: `@${ref}` });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Next page"');
    expect(fx.requests.filter(request => request.endsWith("/catalog"))).toHaveLength(1);
  }, 30_000);

  run("waits for the current document when navigation answers before parsing and load handlers", async () => {
    let navigations = 0;
    let snapshots = 0;
    let firstState: unknown;
    let delayReply = false;
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      if (command.action === "snapshot" && ++snapshots === 1 && delayReply) {
        const early = await relayCommand(spec, session, command, ms);
        const loaded = await relayCommand(spec, session, { action: "waitforloadstate", state: "load", timeout: 5_000 }, ms);
        expect(loaded.success).toBe(true);
        return early;
      }
      if (command.action !== "navigate") return relayCommand(spec, session, command, ms);
      navigations++;
      const result = await relayCommand(spec, session, { ...command, waitUntil: "none" }, ms);
      await expect.poll(async () => {
        const page = await relayCommand(spec, session, { action: "evaluate", script: "[location.href, document.readyState]" }, ms);
        const value = page.data?.result;
        if (!Array.isArray(value)) return;
        firstState = value[1];
        return value[0];
      }).toBe(command.url);
      return result;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/warm", "<title>Ready</title>") });
      for (const kind of ["parser", "deferred", "image", "reply"]) {
        delayReply = kind === "reply";
        const path = "/opening-" + kind;
        const image = kind === "image";
        const asset = path + (image ? ".svg" : ".js");
        host.fx.route(asset, { delayMs: 600, type: image ? "image/svg+xml" : "text/javascript", body: image ? '<svg xmlns="http://www.w3.org/2000/svg"/>' : "document.title = 'Parsed'" });
        const resource = image ? `<img src="${asset}">` : `<script src="${asset}" ${kind === "deferred" ? "defer" : ""}></script>`;
        const url = host.fx.page(path, `<!doctype html><title>Report</title>${resource}
          <button id="next" onpointerdown="if (event.isTrusted) document.title='Selected'">Pending</button>
          <script>addEventListener("load", () => next.textContent = "Use report")</script>`);
        firstState = undefined;
        navigations = snapshots = 0;
        const opened = await host.call("agent_browser_open", { url });
        expect(["loading", "interactive"]).toContain(firstState);
        expect(opened.isError, textOf(opened)).not.toBe(true);
        const ref = /button "Use report".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
        expect(ref, textOf(opened)).toBeTruthy();
        expect(navigations).toBe(1);
        expect(snapshots).toBe(2);
        expect(host.fx.requests.filter(r => r.endsWith(path))).toHaveLength(1);
        const clicked = await host.call("agent_browser_click", { selector: "@" + ref });
        expect(clicked.isError, textOf(clicked)).not.toBe(true);
        expect(textOf(await host.call("agent_browser_eval", { script: "document.title" }))).toBe('"Selected"');
      }
      delayReply = false;
      navigations = snapshots = 0;
      host.fx.route("/long.js", { delayMs: 12_000, type: "text/javascript", body: "document.title='Late'" });
      const url = host.fx.page("/unready", '<title>Pending</title><script src="/long.js"></script><button>Late</button>');
      const unready = await host.call("agent_browser_open", { url });
      expect(unready.isError, textOf(unready)).toBe(true);
      expect(textOf(unready)).toContain("still loading");
      expect(navigations).toBe(1);
      expect(snapshots).toBe(1);
    } finally {
      await host.close();
    }
  }, 60_000);

  run("returns late dialog fields in the first view and leaves an identical background field alone", async () => {
    let snapshots = 0;
    let arrival = "present";
    const dialog = '<section role="dialog"><input aria-label="Find"></section>';
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      const reply = await relayCommand(spec, session, command, ms);
      if (command.action === "snapshot" && ++snapshots === 1 && arrival !== "present") {
        const script = arrival === "modal"
          ? 'document.body.insertAdjacentHTML("beforeend", \'<dialog><input aria-label="Find"></dialog>\'); document.querySelector("dialog").showModal()'
          : `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(dialog)})`;
        expect((await relayCommand(spec, session, { action: "evaluate", script }, ms)).success).toBe(true);
      }
      return reply;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/warm-input", "<title>Ready</title>") });
      for (const mode of ["modal", "late", "present"]) {
        arrival = mode;
        const late = mode !== "present";
        snapshots = 0;
        const path = "/" + mode + "-input";
        const url = host.fx.page(path, '<title>Search</title><input aria-label="Find" value="Keep">' + (late ? "" : dialog));
        const tree = textOf(await host.call("agent_browser_open", { url }));
        const refs = Array.from(tree.matchAll(/textbox "Find".*?ref=(e\d+)/gu), m => m[1]);
        expect(refs, tree).toHaveLength(mode === "modal" ? 1 : 2);
        expect(snapshots).toBe(late ? 2 : 1);
        expect(host.fx.requests.filter(request => request.endsWith(path))).toHaveLength(1);
        const fill = await host.call("agent_browser_fill", { selector: "@" + refs.at(-1), text: "Invoices" });
        expect(fill.isError, textOf(fill)).not.toBe(true);
        const values = await host.call("agent_browser_eval", { script: 'Array.from(document.querySelectorAll("input"), field => field.value)' });
        expect(JSON.parse(textOf(values))).toEqual(["Keep", "Invoices"]);
      }
    } finally {
      await host.close();
    }
  }, 30_000);

  run("refreshes late dialog controls once in the isolated page, even when a label repeats", async () => {
    let inject = "";
    let snapshots = 0;
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      const reply = await relayCommand(spec, session, command, ms);
      if (command.action === "snapshot" && ++snapshots === 1 && inject) {
        const added = await relayCommand(spec, session, { action: "evaluate", script: inject }, ms);
        expect(added.data?.result).toBe(true);
      }
      return reply;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/ready", "<title>Ready</title>") });
      for (const panel of ["dialog", "shadow", "popover", "roles"]) {
        const role = panel === "roles" ? "alertdialog dialog" : "dialog";
        const root = panel === "shadow" ? 'document.body.appendChild(document.createElement("div")).attachShadow({mode:"open"})' : "document.body";
        inject = `(() => {
          const box = document.createElement("section");
          if (${panel === "popover"}) box.popover = "manual";
          else box.role = ${JSON.stringify(role)};
          box.innerHTML = '<button onpointerdown="if(event.isTrusted)document.title=42">Close</button>';
          ${root}.appendChild(box);
          if (box.popover) box.showPopover();
          const list = document.querySelectorAll.bind(document);
          document.querySelectorAll = selector => selector.includes("dialog") ? [] : list(selector);
          return true;
        })()`;
        snapshots = 0;
        const path = "/duplicate-" + panel;
        const url = host.fx.page(path, '<title>Ready</title><button onpointerdown="document.title=0">Close</button>');
        const tree = textOf(await host.call("agent_browser_open", { url }));
        const refs = Array.from(tree.matchAll(/button "Close".*?ref=(e\d+)/gu), m => m[1]);
        expect(refs, tree).toHaveLength(2);
        expect(snapshots).toBe(2);
        expect(host.fx.requests.filter(request => request.endsWith(path))).toHaveLength(1);
        const clicked = await host.call("agent_browser_click", { selector: "@" + refs[1] });
        expect(clicked.isError, textOf(clicked)).not.toBe(true);
        expect(textOf(await host.call("agent_browser_eval", { script: "document.title" }))).toBe('"42"');
      }
      const choices = Array.from({ length: 80 }, (_, n) => `<button>Option ${n}</button>`).join("");
      const list = host.fx.page("/long-dialog", `<section role="dialog">${choices}</section>`);
      inject = `(() => {
        document.querySelector("section").insertAdjacentHTML("beforeend", "<button>Apply selection</button>");
        return true;
      })()`;
      snapshots = 0;
      const updated = await host.call("agent_browser_open", { url: list });
      expect(textOf(updated)).toContain('button "Apply selection"');
      expect(snapshots).toBe(2);
      inject = "";
      snapshots = 0;
      const unchanged = await host.call("agent_browser_open", { url: list });
      expect(textOf(unchanged)).toContain('button "Option 79"');
      expect(snapshots).toBe(1);
      snapshots = 0;
      const url = host.fx.page("/present", `<div role="dialog">
        <span id="caption">Choose dates</span><button aria-labelledby="caption">Change</button>
        <button>Next<span aria-hidden="true">2</span></button>
        <div hidden><button>Other</button></div></div>`);
      const current = await host.call("agent_browser_open", { url });
      expect(textOf(current)).toContain('button "Choose dates"');
      expect(snapshots).toBe(1);
    } finally {
      await host.close();
    }
  }, 60_000);

  run("can press the observed button and open the next page after a stylesheet blocks the first paint", async () => {
    fx.route("/held.css", { body: "button { color: green }", type: "text/css", delayMs: 45_000 });
    const url = fx.page("/slow-style", `<!doctype html><title>Pending</title><link rel="stylesheet" href="/held.css">
      <button onclick="if (event.isTrusted) document.title += ' pressed'">Check status</button>`);
    const opened = await call("agent_browser_open", { url });
    expect(opened.isError, textOf(opened)).not.toBe(true);
    expect(textOf(opened)).toMatch(/incomplete/i);
    const ref = /button "Check status" \[ref=(e\d+)\]/u.exec(textOf(opened))?.[1];
    expect(ref).toBeTruthy();
    await fixture.resetMouse();
    const clicked = await call("agent_browser_click", { selector: `@${ref}` });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Pending pressed"');
    const next = await call("agent_browser_open", { url: fx.page("/after-style", "<title>Next</title><button>Confirm</button>") });
    expect(next.isError, textOf(next)).not.toBe(true);
    expect(textOf(next)).toContain('button "Confirm"');
    expect(fx.requests.filter(request => request.endsWith("/slow-style"))).toHaveLength(1);
    expect(fx.requests.filter(request => request.endsWith("/held.css"))).toHaveLength(1);
  }, 60_000);

  run("unblocks a script after the body starts and lets the stylesheet finish", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 6_000);
    fx.route("/delayed.css", { type: "text/css", body: "#after { color: rgb(7, 8, 9) }", delayMs: 2_000 });
    const url = fx.page("/blocked-script", `<!doctype html><title>Loading</title>
      <link rel="stylesheet" href="/delayed.css"><button>Before</button>
      <script>document.title="Parsed"</script><button id="after">After</button>`);
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('document.body?.innerText')).toBe("Before");
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read('[document.title, document.readyState, document.querySelector("link").disabled]')).toEqual(["Parsed", "interactive", false]);
    await fixture.resetMouse();
    expect((await command({ action: "waitforloadstate", state: "load", timeout: 5_000 })).success).toBe(true);
    expect(await read('getComputedStyle(document.getElementById("after")).color')).toBe("rgb(7, 8, 9)");
    expect(fx.requests.filter(request => request.endsWith("/delayed.css"))).toHaveLength(1);
  }, 30_000);

  run("only follows a stalled renderer into the requested new document in its original tab", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    const tabs = (await command({ action: "tab_list" })).data?.tabs;
    const tab: unknown = Array.isArray(tabs) && tabs.find(t => t.active)?.targetId;
    if (typeof tab !== "string") throw new Error("Missing fixture tab");
    fx.route("/head-delay.js", { type: "text/javascript", body: 'document.title = "Arrived"', delayMs: 1_200 });
    const url = fx.page("/eventual", '<!doctype html><title>Waiting</title><script src="/head-delay.js"></script><button>Check</button>');
    const startedAt = Date.now();
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const pending = { url, timeoutMs: 0, stalled: { tab, startedAt } };
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    expect(await read("document.body === null")).toBe(true);
    expect(await recoverDocument(command, pending, () => true)).toBe(true);
    expect(await read("document.body.innerText")).toBe("Check");
    expect(await read("document.title")).toBe("Arrived");
    expect(fx.requests.filter(request => request.endsWith("/eventual"))).toHaveLength(1);
    const stale = { ...pending, stalled: { tab, startedAt: Date.now() } };
    expect(await recoverDocument(command, stale, () => true)).toBe(false);
    expect(await recoverDocument(command, { ...pending, stalled: { tab: "other", startedAt } }, () => true)).toBe(false);
    expect(await recoverDocument(command, pending, () => true, () => 1_100)).toBe(false);
    let active = true;
    const interrupted: AgentCommand = async body => {
      active = false;
      return command(body);
    };
    expect(await recoverDocument(interrupted, pending, () => active)).toBe(false);
  }, 30_000);

  run.each(["before the recovery context", "after the recovery read", "during the snapshot"])("rejects a same-URL reload %s", async phase => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    const url = fx.page("/recover-reload", "<title>Loaded</title><button>Details</button>");
    await call("agent_browser_open", { url });
    const send = CdpSession.prototype.send;
    let reloaded = false;
    const reload = async () => {
      reloaded = true;
      expect((await command({ action: "navigate", url, waitUntil: "load" })).success).toBe(true);
    };
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, method, params, options) {
      if (!reloaded && method === "Page.createIsolatedWorld" && phase === "before the recovery context") await reload();
      const answer = await send.call(this, method, params, options);
      if (!reloaded && method === "Runtime.evaluate" && phase === "after the recovery read") await reload();
      return answer;
    });
    try {
      const recovered = await recoverDocument(command, { url, timeoutMs: 0 }, () => true, undefined, async () => {
        if (phase === "during the snapshot") await reload();
      });
      expect(reloaded).toBe(true);
      expect(recovered).toBe(false);
    } finally {
      intercept.mockRestore();
    }
  }, 30_000);

  run("waits for a script blocking a painted page before trusting controls", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/late.js", { type: "text/javascript", body: 'document.title="Ready"', delayMs: 1_500 });
    const url = fx.page("/late-script", `<!doctype html><title>Loading</title><p>Welcome</p>
      <script src="/late.js"></script><button>Details</button>`);
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('performance.getEntriesByType("paint").length > 0')).toBe(true);
    expect(await read('document.readyState')).toBe("loading");
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true, () => 1_100)).toBe(false);
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read('[document.title, document.querySelector("button").innerText]')).toEqual(["Ready", "Details"]);
    expect(fx.requests.filter(request => request.endsWith("/late-script"))).toHaveLength(1);
    expect(fx.requests.filter(request => request.endsWith("/late.js"))).toHaveLength(1);
  }, 30_000);

  run("leaves a slow image loading and refuses another address, a fresh document and a takeover", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/held.svg", { type: "image/svg+xml", body: "<svg/>", delayMs: 15_000 });
    const url = fx.page("/slow-image", '<!doctype html><button>Check</button><img src="/held.svg">');
    expect((await command({ action: "navigate", url, waitUntil: "domcontentloaded" })).success).toBe(true);
    const timedOut = { url, timeoutMs: 1 };
    expect(await recoverDocument(command, { ...timedOut, url: url + "?other" }, () => true)).toBe(false);
    expect(await recoverDocument(command, { url, timeoutMs: 25_000 }, () => true)).toBe(false);
    expect(await recoverDocument(command, timedOut, () => false)).toBe(false);
    expect(await recoverDocument(command, timedOut, () => true)).toBe(true);
    expect((await command({ action: "evaluate", script: "document.readyState" })).data?.result).toBe("interactive");
  }, 30_000);

  run("lets a deferred script finish on a painted document without repeating navigation", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/deferred.js", { type: "text/javascript", body: 'document.querySelector("button").textContent="Ready"', delayMs: 6_600 });
    const url = fx.page("/deferred", '<!doctype html><button>Pending</button><script defer src="/deferred.js"></script>');
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('document.readyState==="interactive" && performance.getEntriesByType("paint").length>0')).toBe(true);
    expect(await read('document.body.innerText')).toBe("Pending");
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read('document.body.innerText')).toBe("Ready");
    expect(fx.requests.filter(request => request.endsWith("/deferred"))).toHaveLength(1);
    expect(fx.requests.filter(request => request.endsWith("/deferred.js"))).toHaveLength(1);
  }, 30_000);

  run("checks the final controls when parsing finishes during recovery but a deferred script is still pending", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/parse.js", { type: "text/javascript", body: 'document.title = "Parsed"', delayMs: 2_500 });
    fx.route("/controls.js", { type: "text/javascript", body: 'document.querySelector("button").textContent = "Choose"', delayMs: 6_600 });
    const url = fx.page("/stages", '<!doctype html><button>Pending</button><script src="/parse.js"></script><script defer src="/controls.js"></script>');
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('document.readyState === "loading" && performance.getEntriesByType("paint").length > 0')).toBe(true);
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read("document.body.innerText")).toBe("Choose");
    for (const path of ["/stages", "/parse.js", "/controls.js"]) {
      expect(fx.requests.filter(request => request.endsWith(path))).toHaveLength(1);
    }
  }, 30_000);

  run("waits for a partially loaded script sequence before the body", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/setup.js", { type: "text/javascript", body: 'document.title = "First"', delayMs: 220 });
    fx.route("/head-slow.js", { type: "text/javascript", body: 'document.title += " Ready"', delayMs: 2_700 });
    const url = fx.page("/head-stages", '<!doctype html><head><script src="/setup.js"></script><script src="/head-slow.js"></script></head><body><button>Choose</button></body>');
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('!document.body && document.title === "First"')).toBe(true);
    const deadline = Date.now() + 1_250;
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true, () => deadline - Date.now())).toBe(false);
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read("document.title")).toBe("First Ready");
    expect(await read("document.body.innerText")).toBe("Choose");
    expect(fx.requests.filter(request => request.endsWith("/head-stages"))).toHaveLength(1);
  }, 20_000);

  run("ignores an unrelated async response when a lone script blocks the body", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/unrelated.js", { type: "text/javascript", body: 'document.title = "Unrelated"' });
    fx.route("/blocking.js", { type: "text/javascript", body: 'document.title = "Complete"', delayMs: 3_500 });
    const url = fx.page("/head-async", '<!doctype html><head><script async src="/unrelated.js"></script><script src="/blocking.js"></script></head><body><button>Choose</button></body>');
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async () => (await command({ action: "evaluate", script: "document.title" })).data?.result;
    await expect.poll(read).toBe("Unrelated");
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(false);
    expect(await read()).toBe("Unrelated");
  }, 15_000);

  run("keeps waiting when one deferred script finishes and another is still loading", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/first-stage.js", { type: "text/javascript", body: 'document.title = "First"', delayMs: 2_500 });
    fx.route("/last-stage.js", { type: "text/javascript", body: 'document.querySelector("button").textContent = document.title + " choice"', delayMs: 17_500 });
    const url = fx.page("/slow-stages", '<!doctype html><button>Pending</button><script defer src="/first-stage.js"></script><script defer src="/last-stage.js"></script>');
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    const read = async (script: string) => (await command({ action: "evaluate", script })).data?.result;
    await expect.poll(() => read('document.readyState === "interactive" && performance.getEntriesByType("paint").length > 0')).toBe(true);
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(true);
    expect(await read("document.body.innerText")).toBe("First choice");
    for (const path of ["/slow-stages", "/first-stage.js", "/last-stage.js"]) {
      expect(fx.requests.filter(request => request.endsWith(path))).toHaveLength(1);
    }
  }, 45_000);

  run("leaves an unfinished document alone and lets the next page receive input", async () => {
    const command: AgentCommand = body => relayCommand(fixture.spec, fixture.session, body, 5_000);
    fx.route("/before-body.css", { type: "text/css", body: "button { color: red }", delayMs: 15_000 });
    const url = fx.page("/before-body", `<!doctype html><title>Waiting</title>
      <link rel="stylesheet" href="/before-body.css"><script>document.title = "Parsed"</script><button>Send</button>`);
    expect((await command({ action: "navigate", url, waitUntil: "none" })).success).toBe(true);
    expect((await command({ action: "evaluate", script: "document.readyState" })).data?.result).toBe("loading");
    expect(await recoverDocument(command, { url, timeoutMs: 1 }, () => true)).toBe(false);
    expect((await command({ action: "evaluate", script: "document.readyState" })).data?.result).toBe("loading");
    const next = await call("agent_browser_open", { url: fx.page("/after-head", `<button onclick="if (event.isTrusted) document.title='Fresh click'">Fresh</button>`) });
    expect(textOf(next)).toContain('button "Fresh"');
    await fixture.resetMouse();
    const clicked = await call("agent_browser_click", { selector: "button" });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Fresh click"');
  }, 30_000);

  run("uses a small opening in a clipping path without pressing its neighbour", async () => {
    const url = fx.page("/aperture", `<!doctype html><title>Ready</title>
      <button onclick="document.title='Other'">Cancel</button>
      <button id="save" onclick="document.title='Saved'">Save</button>
      <style>button{position:absolute;left:50px;top:75px;width:170px;height:60px}#save{clip-path:inset(3px 112px 35px 40px)}</style>`);
    await call("agent_browser_open", { url });
    const result = await call("agent_browser_click", { selector: "#save" });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toContain("Saved");
  }, 60_000);

  run("waits for a late selector and reports a single click after the button is enabled", async () => {
    const url = fx.page("/late-button", '<!doctype html><title>Log</title><main></main>');
    await call("agent_browser_open", { url });
    const delay = (script: string) => call("agent_browser_eval", { script: `setTimeout(() => { ${script} }, 180); 0` });
    await delay('document.body.innerHTML = `<button id="next" onclick="document.title+=1">Continue</button>`');
    const first = await call("agent_browser_click", { selector: "#next" });
    expect(first.isError, textOf(first)).not.toBe(true);
    await call("agent_browser_eval", { script: 'document.querySelector("button").disabled = true' });
    const page = textOf(await call("agent_browser_snapshot", {}));
    const ref = /button "Continue".*ref=(e\d+)/u.exec(page)?.[1];
    expect(ref, page).toBeTruthy();
    await delay('document.querySelector("button").disabled = false');
    const second = await call("agent_browser_click", { selector: "@" + ref });
    expect(second.isError, textOf(second)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toContain("Log11");
  }, 60_000);

  run("requires fresh refs after an ambiguous remote role lookup changes the daemon snapshot", async () => {
    const url = fx.page("/remote-roles", '<button onclick="document.title=1">Save</button>');
    await call("agent_browser_open", { url });
    const command = (body: Record<string, unknown>, ms: number) => relayCommand(fixture.spec, fixture.session, body, ms);
    const tool = vi.fn(call);
    const remote = new BrowserRuntime({ remote: () => ({
      command, callCommand: command, tool, loginEngine: async () => null, screenshot: async () => Buffer.alloc(0), plan: async () => [],
    }) });
    const invoke = (name: string, args = {}) => remote.agentRpc(fixture.session, fixture.spec, "tools/call", { name, arguments: args }) as ReturnType<typeof call>;
    const snapshot = async () => textOf(await invoke("agent_browser_snapshot"));
    const click = (selector: string) => invoke("agent_browser_click", { selector });
    try {
      const saved = /button "Save".*?ref=(e\d+)/u.exec(await snapshot())?.[1];
      expect(saved).toBeTruthy();
      await call("agent_browser_eval", { script: `document.body.insertAdjacentHTML("afterbegin", '<button onclick="document.title=2">Save</button>')` });
      expect(textOf(await click('role=button[name="Save"]'))).toMatch(/multiple elements/iu);
      expect(textOf(await click("@" + saved))).toMatch(/fresh snapshot/iu);
      expect(tool.mock.calls.some(([name]) => name === "agent_browser_click")).toBe(false);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('""');
      const refreshed = [...(await snapshot()).matchAll(/button "Save".*?ref=(e\d+)/gu)];
      expect(refreshed).toHaveLength(2);
      expect((await click("@" + refreshed[1]![1])).isError).not.toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"1"');
    } finally {
      await remote.closeAll();
    }
  }, 30_000);

  run("opens the requested summary among thirteen identical names", async () => {
    const html = Array.from({ length: 13 }, (_, index) =>
      '<details><summary id="item' + index + '" onclick="document.title=this.id">Details</summary></details>').join("");
    const tree = textOf(await call("agent_browser_open", { url: fx.page("/disclosures", html) }));
    const refs = Array.from(tree.matchAll(/(?:summary|disclosuretriangle) "Details".*?ref=(e\d+)/giu), match => "@" + match[1]);
    expect(refs, tree).toHaveLength(13);
    const result = await call("agent_browser_click", { selector: refs.at(-1) });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"item12"');
  }, 30_000);

  run("presses the visible menu in a responsive navigation bar with a hidden attribute", async () => {
    const url = fx.page("/responsive-nav", `<!doctype html><title>Ready</title>
      <style>@media (min-width: 600px) { nav[hidden] { display: flex } }</style>
      <nav hidden><button onclick="document.title='Menu'"><span>Planets</span></button></nav>
      <button role="tab" onclick="document.title='Tab'">Planets</button>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Planets".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Menu"');
  }, 60_000);

  for (const change of ["destination", "replacement"]) {
    run(`checks the original control after a ${change} change inside a closed shadow root`, async () => {
      const url = fx.page("/closed-" + change, `<!doctype html><title>Log</title>
        <button onpointerdown="document.title+=':outside'">Continue</button><div id="host"></div>
        <script>
          const root = host.attachShadow({ mode: "closed" });
          root.innerHTML = '<form action="/save"><button>Continue</button></form>';
          root.addEventListener("submit", event => event.preventDefault());
          root.addEventListener("pointerdown", event => { if (event.isTrusted) document.title += ":inside"; });
          document.addEventListener("changeAction", () => {
            const button = root.querySelector("button");
            if ("${change}" === "destination") button.form.action = "/remove";
            else button.replaceWith(button.cloneNode(true));
          });
        </script>`);
      const inside = (text: string) => {
        const matches = Array.from(text.matchAll(/button "Continue".*?ref=(e\d+)/gu), match => match[1]);
        expect(matches, text).toHaveLength(2);
        return "@" + matches[1];
      };
      const selector = inside(textOf(await call("agent_browser_open", { url })));
      const setup = await call("agent_browser_eval", { script: 'document.dispatchEvent(new Event("changeAction"))' });
      expect(setup.isError, textOf(setup)).not.toBe(true);
      const stale = await call("agent_browser_click", { selector });
      expect(stale.isError, textOf(stale)).toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log"');
      const current = inside(textOf(await call("agent_browser_snapshot", { compact: true })));
      const fresh = await call("agent_browser_click", { selector: current });
      expect(fresh.isError, textOf(fresh)).not.toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log:inside"');
    }, 60_000);
  }

  run("finds a closed component when a hidden component contains a different button", async () => {
    const url = fx.page("/hidden-host", `<!doctype html><title>Waiting</title>
      <section aria-hidden="true" id="other"></section>
      <button aria-hidden="TRUE">Hidden button</button>
      <div id="host"></div>
      <script>
        other.attachShadow({ mode: "open" }).innerHTML = "<button>Other</button>";
        const root = host.attachShadow({ mode: "closed" });
        root.innerHTML = "<button>Continue</button>";
        root.addEventListener("click", event => { if (event.isTrusted) document.title = "Done"; });
      </script>`);
    const opened = await call("agent_browser_open", { url });
    const ref = /button "Continue".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
    expect(ref, textOf(opened)).toBeTruthy();
    const clicked = await call("agent_browser_click", { selector: "@" + ref });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Done"');
  }, 30_000);

  run("keeps a closed listbox option distinct from hidden and suggested choices", async () => {
    const url = fx.page("/hidden-options", `<!doctype html><title>Waiting</title>
      <select hidden><option>One</option></select>
      <datalist id="suggestions"><option>Two</option></datalist>
      <div id="host"></div>
      <script>
        const root = host.attachShadow({ mode: "closed" });
        root.innerHTML = '<div role="listbox"><div role="option" tabindex="0">Three</div></div>';
        root.addEventListener("click", event => { if (event.isTrusted) document.title = event.target.textContent; });
      </script>`);
    const opened = await call("agent_browser_open", { url });
    const ref = /option "Three".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
    expect(ref, textOf(opened)).toBeTruthy();
    const clicked = await call("agent_browser_click", { selector: "@" + ref });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Three"');
  }, 30_000);

  run("distinguishes repeated tab labels and refuses a replacement with the same label", async () => {
    const tabs = Array.from({ length: 16 }, (_, n) =>
      `<button role="tab" onpointerdown="if(event.isTrusted)document.title+=':${n}'">Details</button>`);
    const url = fx.page("/repeated-tabs", `<!doctype html><title>Log</title><div role="tablist">${tabs.join("")}</div>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const refs = Array.from(tree.matchAll(/tab "Details".*?ref=(e\d+)/gu), match => match[1]);
    expect(refs, tree).toHaveLength(16);
    const picked = await call("agent_browser_click", { selector: "@" + refs[13] });
    expect(picked.isError, textOf(picked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log:13"');
    const replaced = await call("agent_browser_eval", { script: `(() => {
      const tab = document.querySelectorAll('[role="tab"]')[13];
      tab.replaceWith(tab.cloneNode(true));
    })()` });
    expect(replaced.isError, textOf(replaced)).not.toBe(true);
    const stale = await call("agent_browser_click", { selector: "@" + refs[13] });
    expect(stale.isError, textOf(stale)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log:13"');
  }, 30_000);

  for (const { kind, body, change } of [
    { kind: "submitter", body: '<form onsubmit="event.preventDefault()"><button id="take" name="task" value="save">Continue</button></form>', change: 'take.value="delete"' },
    { kind: "tab", body: '<button role="tab" id="take" aria-controls="first">Continue</button><div id="first"></div><div id="second"></div>', change: 'take.setAttribute("aria-controls","second")' },
    { kind: "list item", body: '<ul><li><h3 id="account">Birch</h3><button id="take">Continue</button></li></ul>', change: 'account.textContent="Maple"' },
    { kind: "article header", body: '<article><header><h2 id="account">Birch</h2></header><button id="take">Continue</button></article>', change: 'account.textContent="Maple"' },
    { kind: "fieldset", body: '<fieldset><legend id="account">Birch</legend><button id="take">Continue</button></fieldset>', change: 'account.textContent="Maple"' },
    { kind: "group", body: '<h2 id="account">Birch</h2><section role="group" aria-labelledby="account"><button id="take">Continue</button></section>', change: 'account.textContent="Maple"' },
    { kind: "disclosure", body: '<button id="take" aria-controls="one">Continue</button><section id="one"></section><section id="two"></section>', change: 'take.setAttribute("aria-controls","two")' },
    { kind: "popover", body: '<button id="take" popovertarget="one">Continue</button><div id="one" popover></div><div id="two" popover></div>', change: 'take.setAttribute("popovertarget","two")' },
    { kind: "form owner", body: '<form id="one"><button id="take">Continue</button></form><form id="two"></form>', change: 'two.append(take)' },
    { kind: "radio destination", body: '<form id="one" action="/add"><input id="take" type="radio" aria-label="Continue"></form>', change: 'one.action="/remove"' },
    { kind: "region", body: '<h2 id="account">Birch</h2><section aria-labelledby="account"><button id="take">Continue</button></section>', change: 'account.textContent="Maple"' },
    { kind: "radio owner", body: '<form id="one"></form><form id="two"></form><input id="take" type="radio" form="one" aria-label="Continue">', change: 'take.setAttribute("form","two")' },
    { kind: "download", body: '<a id="take" href="#next">Continue</a>', change: 'take.setAttribute("download","file.txt")' },
    { kind: "submitting tab", body: '<form action="/save" onsubmit="event.preventDefault()"><button role="tab" id="take" aria-controls="first">Continue</button><div id="first"></div></form>', change: 'take.form.action="/remove"' },
  ]) {
    run(`refuses a changed action behind a ${kind} with the same name`, async () => {
      const url = fx.page("/change-" + kind.replaceAll(" ", "-"), `<!doctype html><title>Ready</title>${body}
        <script>take.onpointerdown=()=>document.title="Pressed"</script>`);
      const tree = textOf(await call("agent_browser_open", { url }));
      const ref = /"Continue".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      const changed = await call("agent_browser_eval", { script: change });
      expect(changed.isError, textOf(changed)).not.toBe(true);
      const stale = await call("agent_browser_click", { selector: "@" + ref });
      expect(stale.isError, textOf(stale)).toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
    }, 30_000);
  }

  run("rejects a link moved to a different record on hover and accepts a fresh reference", async () => {
    await fixture.resetMouse();
    const url = fx.page("/new-account", `<!doctype html><title>Ready</title>
      <article id="account" aria-label="Birch"><a id="take" href="#details">Details</a></article>
      <script>
        take.onpointerenter=()=>account.setAttribute("aria-label","Maple");
        take.onpointerdown=e=>{ if(e.isTrusted) document.title+="!" };
        take.onclick=e=>{ e.preventDefault(); if(e.isTrusted) document.title+=account.getAttribute("aria-label") };
      </script>`);
    const click = (tree: string) => {
      const ref = /link "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      return call("agent_browser_click", { selector: "@" + ref });
    };
    const stale = await click(textOf(await call("agent_browser_open", { url })));
    expect(stale.isError, textOf(stale)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
    const fresh = await click(textOf(await call("agent_browser_snapshot", {})));
    expect(fresh.isError, textOf(fresh)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready!Maple"');
  }, 30_000);

  run("reports an incomplete press if a form changes destination before the click", async () => {
    const url = fx.page("/form-change", `<!doctype html><title>Log</title>
      <form action="/view" onsubmit="event.preventDefault();document.title+='Submitted'">
        <button onpointerdown="document.title+='!';this.form.action='/remove'" onclick="document.title+='Clicked'">Review</button>
      </form>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Review".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).toBe(true);
    expect(textOf(result)).toMatch(/press may have taken effect/u);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log!"');
  }, 30_000);

  run("does not let a replacement icon button inherit the original ref", async () => {
    const url = fx.page("/icon-actions", `<!doctype html><title>Ready</title>
      <button id="icon" onpointerdown="document.title='Pressed'"><svg width="24" height="24"></svg></button>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button.*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const changed = await call("agent_browser_eval", { script: "icon.replaceWith(icon.cloneNode(true))" });
    expect(changed.isError, textOf(changed)).not.toBe(true);
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
  }, 30_000);

  for (const type of ["checkbox", "radio"]) {
    run(`chooses one of many equally named ${type} inputs and refuses a changed option`, async () => {
      const choices = Array.from({ length: 18 }, (_, n) =>
        `<input type="${type}" name="options" aria-label="Choose" value="${n}" onpointerdown="if(event.isTrusted)document.title+=':' + this.value">`);
      const url = fx.page(`/many-${type}`, `<!doctype html><title>Log</title>${choices.join("")}`);
      const tree = textOf(await call("agent_browser_open", { url }));
      const refs = Array.from(tree.matchAll(/(?:checkbox|radio) "Choose".*?ref=(e\d+)/gu), match => match[1]);
      expect(refs, tree).toHaveLength(18);
      const picked = await call("agent_browser_click", { selector: "@" + refs[13] });
      expect(picked.isError, textOf(picked)).not.toBe(true);
      const changed = await call("agent_browser_eval", { script: 'document.querySelectorAll("input")[14].value = "other"' });
      expect(changed.isError, textOf(changed)).not.toBe(true);
      const stale = await call("agent_browser_click", { selector: "@" + refs[14] });
      expect(stale.isError, textOf(stale)).toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log:13"');
    }, 30_000);
  }

  run("will not check a different option if the value changes while moving the pointer", async () => {
    const url = fx.page("/change-option", `<!doctype html><title>Ready</title>
      <input type="checkbox" aria-label="Delivery" value="standard" onmouseenter="this.value='express'" onpointerdown="document.title=this.value">`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /checkbox "Delivery".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_check", { selector: "@" + ref });
    expect(result.isError, textOf(result)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
  }, 30_000);

  run("refuses a hidden menu copy that takes the visible menu's place after the snapshot", async () => {
    const url = fx.page("/replaced-nav", `<!doctype html><title>Ready</title>
      <nav><button onclick="document.title='Menu'">Planets</button></nav>
      <nav hidden><button onpointerdown="document.title='Wrong'">Planets</button></nav>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Planets".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: 'document.querySelector("nav").remove(); document.querySelector("nav").hidden = false' });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
  }, 60_000);

  run("keeps the named action when its decorative counter changes", async () => {
    const url = fx.page("/counter", '<!doctype html><button onclick="document.title=42">Continue <span aria-hidden="true">1</span></button>');
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Continue\s*".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: 'document.querySelector("span").textContent = "2"' });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toContain("42");
  }, 60_000);

  run("allows a new numeric badge on the same explicitly named action", async () => {
    const url = fx.page("/badge", '<!doctype html><button id="go" aria-label="Continue" onclick="document.title=42"><span>Continue</span></button>');
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Continue".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: 'go.append(" (3)")' });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toContain("42");
  }, 60_000);

  run("keeps the same role and caption through redundant ARIA changes", async () => {
    const url = fx.page("/same-role", '<!doctype html><button id="go" onclick="document.title=42">Continue</button>');
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Continue".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: 'go.setAttribute("role","button");go.setAttribute("aria-label"," Continue  ")' });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toContain("42");
  }, 60_000);

  run("checks and unchecks without pressing a button revealed over the field", async () => {
    for (const verb of ["check", "uncheck"]) {
      const url = fx.page("/toggle-" + verb, `<!doctype html><title>Ready</title>
        <input type="checkbox" aria-label="News" id="news" ${verb === "uncheck" ? "checked" : ""}
          style="width:120px;height:45px;margin:30px" onmouseenter="cover.hidden=false">
        <button id="cover" hidden style="position:fixed;inset:0">Send</button>
        <script>addEventListener("pointerdown", () => document.title="Pressed", true)</script>`);
      const page = textOf(await call("agent_browser_open", { url }));
      const ref = /checkbox "News".*ref=(e\d+)/u.exec(page)?.[1];
      expect(ref, page).toBeTruthy();
      const answer = await call("agent_browser_" + verb, { selector: verb === "check" ? "#news" : "@" + ref });
      expect(answer.isError, textOf(answer)).toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
      expect(textOf(await call("agent_browser_eval", { script: "news.checked" }))).toBe(String(verb === "uncheck"));
    }
  }, 60_000);

  run("confirms checkbox state without toggling it twice", async () => {
    const url = fx.page("/toggle-on-entry", `<!doctype html><title>Log</title>
      <input id="auto" type="checkbox" onmouseenter="this.checked=true" onpointerdown="document.title+='A'">
      <div id="control" role="switch" aria-checked="false" onpointerdown="document.title+='B'"
        onclick="this.setAttribute('aria-checked',this.getAttribute('aria-checked')==='false')">Updates</div>`);
    await call("agent_browser_open", { url });
    for (const selector of ["#auto", "#control", "#control"]) {
      const result = await call("agent_browser_check", { selector });
      expect(result.isError, textOf(result)).not.toBe(true);
    }
    const result = await call("agent_browser_uncheck", { selector: "#control" });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogBB"');
    expect(textOf(await call("agent_browser_eval", { script: "auto.checked" }))).toBe("true");
  }, 60_000);

  run("replaces a field in one trusted input when the page advances focus", async () => {
    const url = fx.page("/focus-after-fill", `<!doctype html><title>Ready</title>
      <input id="search" value="old" aria-label="Search" oninput="document.title+=':'+event.isTrusted; note.focus()">
      <textarea id="note" oninput="document.title+=':wrong'">untouched</textarea>`);
    const page = await call("agent_browser_open", { url });
    const ref = /textbox "Search" \[ref=(e\d+)\]/u.exec(textOf(page))?.[1];
    expect(ref).toBeTruthy();
    for (const [selector, text] of [["@" + ref, "first"], ["#search", "second"]] as const) {
      const answer = await call("agent_browser_fill", { selector, text });
      expect(answer.isError, textOf(answer)).not.toBe(true);
      const read = await call("agent_browser_eval", { script: "[search.value, note.value, document.activeElement===note]" });
      expect(JSON.parse(textOf(read))).toEqual([text, "untouched", true]);
    }
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready:true:true"');
  }, 30_000);

  run("refuses a fill when focus is taken before the edit", async () => {
    for (const event of ["focus", "beforeinput"]) {
      const url = fx.page("/redirect-" + event, `<!doctype html><input id="source" value="old" on${event}="other.focus()"><textarea id="other">intact</textarea>`);
      await call("agent_browser_open", { url });
      const answer = await call("agent_browser_fill", { selector: "#source", text: "wrong" });
      expect(answer.isError).toBe(true);
      const read = await call("agent_browser_eval", { script: "[source.value, other.value]" });
      expect(JSON.parse(textOf(read))).toEqual(["old", "intact"]);
    }
  }, 30_000);

  run("refuses a field ref reassigned to a different record or purpose", async () => {
    for (const when of ["snapshot", "focus", "beforeinput"]) {
      const event = when === "snapshot" ? "" : `on${when}="this.setAttribute('aria-label', 'Billing address')"`;
      const url = fx.page("/reused-input-" + when, `<!doctype html><article>
        <h2 id="customer">Ames</h2>
        <input id="address" aria-label="Address" value="old" ${event} oninput="document.title='edited'">
      </article>`);
      const tree = textOf(await call("agent_browser_open", { url }));
      const ref = /textbox "Address" .*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      if (when === "snapshot") await call("agent_browser_eval", { script: 'customer.textContent = "Jones"' });
      const edit = await call("agent_browser_fill", { selector: "@" + ref, text: "new" });
      expect(edit.isError, textOf(edit)).toBe(true);
      const read = await call("agent_browser_eval", { script: '[address.value, document.title === "edited"]' });
      expect(JSON.parse(textOf(read))).toEqual(["old", false]);
    }
  }, 30_000);

  run("fills a search field that hides its placeholder and marks the active section", async () => {
    const url = fx.page("/search-hints", `<!doctype html><form>
      <input id="entry" placeholder="Address" onfocus="this.removeAttribute('placeholder')"
        onbeforeinput="history.replaceState(null, '', '#details')"></form>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /textbox "Address".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const answer = await call("agent_browser_fill", { selector: "@" + ref, text: "Ames" });
    expect(answer.isError, textOf(answer)).not.toBe(true);
    const read = await call("agent_browser_eval", { script: "[entry.value, location.hash]" });
    expect(JSON.parse(textOf(read))).toEqual(["Ames", "#details"]);
  }, 30_000);

  run("presses the rendered contents of a link in an open shadow root", async () => {
    const url = fx.page("/contents-link", `<!doctype html><title>Ready</title><div id="host"></div>
      <button onpointerdown="document.title='Wrong'">Details</button><script>
        host.attachShadow({ mode: "open" }).innerHTML =
          '<a id="more" style="display:contents" href="#details"><span style="display:flex">Details</span></a>';
      </script>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /link "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const reply = await call("agent_browser_click", { selector: "@" + ref });
    expect(reply.isError, textOf(reply)).not.toBe(true);
    const read = await call("agent_browser_eval", { script: "[document.title, location.hash]" });
    expect(JSON.parse(textOf(read))).toEqual(["Ready", "#details"]);
  }, 30_000);

  run("does not click a linked action when a nested button gains a form owner", async () => {
    const url = fx.page("/linked-form", `<!doctype html><title>Ready</title>
      <a href="#detail" style="display:block;width:180px;height:52px">
        <button style="display:block;width:100%;height:100%">Details</button>
      </a><form id="plan" onsubmit="event.preventDefault();document.title='Sent'"></form>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /link "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: `document.querySelector("button").setAttribute("form", "plan")` });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    const check = await call("agent_browser_eval", { script: "[document.title, location.hash]" });
    expect(JSON.parse(textOf(check))).toEqual(["Ready", ""]);
    expect(result.isError, textOf(result)).toBe(true);
  }, 30_000);

  run("guards a custom choice when the associated form changes", async () => {
    const url = fx.page("/custom-form", `<!doctype html><title>Ready</title>
      <form action="/activate"><label for="updates">
        <span role="switch" aria-checked="false" onpointerdown="document.title='Pressed'">Alerts</span>
      </label><input type="checkbox" hidden id="updates" name="alerts" aria-label="Alerts"></form>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /switch "Alerts".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: `document.querySelector("form").action = "/deactivate"` });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    const check = await call("agent_browser_eval", { script: "[document.title, document.querySelector('input').checked]" });
    expect(JSON.parse(textOf(check))).toEqual(["Ready", false]);
    expect(result.isError, textOf(result)).toBe(true);
  }, 30_000);

  run("clicks a custom choice with a matching native field and rejects a changed label", async () => {
    const url = fx.page("/custom-label", `<!doctype html><title>Ready</title>
      <label for="plan"><span role="switch" aria-checked="false">Subscribe</span></label>
      <input type="checkbox" id="plan" hidden aria-label="Subscribe">
      <script>plan.onchange = () => document.querySelector("span").ariaChecked = String(plan.checked)</script>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /switch "Subscribe".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    await call("agent_browser_eval", { script: `document.querySelector("input").setAttribute("aria-label","Cancel")` });
    expect((await call("agent_browser_click", { selector: "@" + ref })).isError).toBe(true);
    const check = await call("agent_browser_eval", { script: "[document.querySelector('input').checked, document.querySelector('span').ariaChecked]" });
    expect(JSON.parse(textOf(check))).toEqual([true, "true"]);
  }, 30_000);

  run("rechecks an enclosing label when a tab gets a new activation target", async () => {
    const url = fx.page("/enclosing-tab", `<!doctype html><title>Ready</title>
      <label for="missing"><span role="tab" tabindex="0" onpointerdown="document.title='Pressed'">Details</span></label>
      <input type="checkbox" id="plan" hidden>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /tab "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: `document.querySelector("label").htmlFor = "plan"` });
    const result = await call("agent_browser_click", { selector: "@" + ref });
    const check = await call("agent_browser_eval", { script: "[document.title, document.querySelector('input').checked]" });
    expect(JSON.parse(textOf(check))).toEqual(["Ready", false]);
    expect(result.isError, textOf(result)).toBe(true);
  }, 30_000);

  run("keeps a link click from activating a nested label for a different field", async () => {
    const url = fx.page("/nested-label", `<!doctype html><title>Ready</title>
      <input id="plan" type="checkbox" hidden>
      <a href="#details" aria-label="Details" style="display:contents" onpointerdown="document.title='Wrong'">
        <label for="plan" style="display:block;width:180px;height:50px"><b>Join</b></label>
      </a>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /link "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_click", { selector: "@" + ref });
    const check = await call("agent_browser_eval", { script: "[document.title, location.hash, document.querySelector('input').checked]" });
    expect(JSON.parse(textOf(check))).toEqual(["Ready", "", false]);
    expect(result.isError, textOf(result)).toBe(true);
  }, 30_000);

  run("keeps background controls and fields with button roles from hiding a closed input", async () => {
    for (const [id, background, modal] of [
      ["input", '<input role="button" aria-label="Other">', false],
      ["editable", '<div role="button" contenteditable>Other</div>', false],
      ["background", '<div role="textbox" aria-label="Name">Other</div>', true],
      ["select", '<select><option>Other</option></select>', true],
    ] as const) {
      const url = fx.page("/focused-" + id, `<!doctype html><title>Ready</title>${background}
        <dialog id="front"><button autofocus>Cancel</button><div id="host"></div></dialog>
        <script>
          const root = host.attachShadow({ mode: "closed" });
          root.innerHTML = '<input aria-label="Name">';
          root.addEventListener("input", () => document.title = root.querySelector("input").value);
          front.${modal ? "showModal" : "show"}();
        </script>`);
      const tree = textOf(await call("agent_browser_open", { url }));
      const ref = /textbox "Name".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      const fill = await call("agent_browser_fill", { selector: "@" + ref, text: "Ames" });
      expect(fill.isError, id + " " + textOf(fill)).not.toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ames"');
    }
  }, 30_000);

  run("follows focus into a closed dialog without trusting a later change of record", async () => {
    const url = fx.page("/focused-closed", `<!doctype html><title>Ready</title>
      <input aria-label="Name" value="keep"><main tabindex="0"></main><script>
        const root = document.querySelector("main").attachShadow({ mode: "closed" });
        root.innerHTML = '<dialog><article><h2>First</h2><input aria-label="Name"></article></dialog>';
        root.addEventListener("input", () => document.title = root.querySelector("input").value);
        window.change = () => { root.querySelector("h2").textContent = "Second"; };
        root.querySelector("dialog").showModal();
      </script>`);
    const refFrom = (tree: string) => {
      const ref = /textbox "Name".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      return "@" + ref;
    };
    const selector = refFrom(textOf(await call("agent_browser_open", { url })));
    await call("agent_browser_eval", { script: "window.change()" });
    expect((await call("agent_browser_fill", { selector, text: "Wrong" })).isError).toBe(true);
    const fresh = refFrom(textOf(await call("agent_browser_snapshot", { compact: true })));
    const result = await call("agent_browser_fill", { selector: fresh, text: "Ames" });
    expect(result.isError, textOf(result)).not.toBe(true);
    const read = await call("agent_browser_eval", { script: '[document.title, document.querySelector("input").value]' });
    expect(JSON.parse(textOf(read))).toEqual(["Ames", "keep"]);
  }, 30_000);

  run("counts visible custom textboxes without hiding a closed component's field", async () => {
    const url = fx.page("/custom-fields", `<!doctype html><title>Ready</title>
      <span role="textbox" aria-label="Code">Example</span>
      <div role="textbox" aria-label="Name" style="display:none"></div>
      <div inert><span role="textbox" aria-label="Name">Other</span></div>
      <div aria-hidden="true"><span role="textbox" aria-label="Name">Other</span></div>
      <span role="textbox" contenteditable aria-label="Description"></span>
      <div id="target"></div><script>
        const root = target.attachShadow({ mode: "closed" });
        root.innerHTML = '<input aria-label="Name">';
        root.addEventListener("input", () => document.title = root.querySelector("input").value);
      </script>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /textbox "Name".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const reply = await call("agent_browser_fill", { selector: "@" + ref, text: "Ames" });
    expect(reply.isError, textOf(reply)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ames"');
  }, 30_000);

  run("keeps a closed component's field tied to the record in the snapshot", async () => {
    const url = fx.page("/closed-entry", `<!doctype html><title>Unchanged</title><div id="host"></div><script>
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML = '<article><h2>Ames</h2><input aria-label="Address" value="old"></article>';
      root.addEventListener("input", () => document.title = "Edited");
      window.change = () => { root.querySelector("h2").textContent = "Jones" };
    </script>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /textbox "Address".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: "window.change()" });
    const edit = await call("agent_browser_fill", { selector: "@" + ref, text: "new" });
    expect(edit.isError, textOf(edit)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Unchanged"');
    const next = textOf(await call("agent_browser_snapshot", { compact: true }));
    const fresh = /textbox "Address".*?ref=(e\d+)/u.exec(next)?.[1];
    expect(fresh, next).toBeTruthy();
    const answer = await call("agent_browser_fill", { selector: "@" + fresh, text: "new" });
    expect(answer.isError, textOf(answer)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Edited"');
  }, 30_000);

  run("refuses to clear an address after the page reuses its row", async () => {
    const url = fx.page("/clear-address", `<!doctype html><table>
      <tr><th id="owner">Ames</th><td><input id="address" aria-label="Address" value="saved"></td></tr>
    </table>`);
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /textbox "Address".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await call("agent_browser_eval", { script: 'owner.innerText="Jones"' });
    const denied = await call("agent_browser_fill", { selector: "@" + ref, text: "" });
    expect(denied.isError, textOf(denied)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "address.value" }))).toBe('"saved"');
    const fresh = await call("agent_browser_fill", { selector: "#address", text: "" });
    expect(fresh.isError, textOf(fresh)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "address.value" }))).toBe('""');
  }, 30_000);

  run("allows a replacement with the same field name and record while refusing the next one", async () => {
    const url = fx.page("/replace-field", `<!doctype html><fieldset>
      <legend id="owner">Ames</legend><input id="address" aria-label="Address" value="old">
    </fieldset>`);
    for (const changed of [false, true]) {
      const tree = textOf(await call("agent_browser_open", { url }));
      const ref = /textbox "Address" .*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      await call("agent_browser_eval", { script: `owner.textContent = "${changed ? "Jones" : "Ames"}"; address.replaceWith(address.cloneNode())` });
      const edit = await call("agent_browser_fill", { selector: "@" + ref, text: "new" });
      expect(!!edit.isError, textOf(edit)).toBe(changed);
      const read = await call("agent_browser_eval", { script: "address.value" });
      expect(JSON.parse(textOf(read))).toBe(changed ? "old" : "new");
    }
  }, 30_000);

  run("leaves both values intact when a different field receives focus and immediately blurs", async () => {
    const url = fx.page("/focus-and-blur", `<!doctype html><title>Ready</title>
      <input id="query" value="saved" onfocus="queueMicrotask(() => { other.focus(); other.blur() })">
      <textarea id="other" oninput="document.title='wrong'">keep</textarea>`);
    await call("agent_browser_open", { url });
    const result = await call("agent_browser_fill", { selector: "#query", text: "new" });
    expect(result.isError, textOf(result)).toBe(true);
    const read = await call("agent_browser_eval", { script: "[query.value, other.value, document.title]" });
    expect(JSON.parse(textOf(read))).toEqual(["saved", "keep", "Ready"]);
  }, 30_000);

  run("fills a field that blurs once before accepting focus", async () => {
    const url = fx.page("/field-blur", `<!doctype html><title>Ready</title>
      <input id="topic" value="old" onfocus="this.onfocus = null; this.blur()" oninput="document.title+=':'+event.isTrusted">`);
    await call("agent_browser_open", { url });
    const answer = await call("agent_browser_fill", { selector: "#topic", text: "lakes" });
    expect(answer.isError, textOf(answer)).not.toBe(true);
    const read = await call("agent_browser_eval", { script: "[topic.value,document.title]" });
    expect(JSON.parse(textOf(read))).toEqual(["lakes", "Ready:true"]);
  }, 30_000);

  run("fills the main document when a different frame closes during focus", async () => {
    fx.page("/other-input", `<!doctype html><input aria-label="Unrelated">`);
    const url = fx.page("/close-frame", `<!doctype html><title>Ready</title>
      <input id="topic" aria-label="Topic" value="old" onfocus="setTimeout(() => document.querySelector('iframe').remove(), 1)"
        oninput="document.title+=':'+event.isTrusted">
      <iframe src="${fx.crossSiteUrl("/other-input")}"></iframe><iframe srcdoc="Footer"></iframe>`);
    await call("agent_browser_open", { url });
    const tree = textOf(await call("agent_browser_snapshot", { compact: true }));
    const ref = /textbox "Topic".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const answer = await call("agent_browser_fill", { selector: "@" + ref, text: "lakes" });
    expect(answer.isError, textOf(answer)).not.toBe(true);
    await expect.poll(async () => textOf(await call("agent_browser_eval", {
      script: "topic.value + '/' + document.title + '/' + frames.length",
    }))).toBe('"lakes/Ready:true/1"');
  }, 30_000);

  run("keeps the fill in a field that passes focus out of a cross-site frame", async () => {
    fx.page("/child-entry", `<!doctype html><input aria-label="Topic" value="old"
      oninput="parent.postMessage(this.value === 'lakes' && event.isTrusted ? 'done' : 'unexpected', '*')">`);
    const url = fx.page("/outer-entry", `<!doctype html><title>Ready</title>
      <input id="next" value="keep"><iframe src="${fx.crossSiteUrl("/child-entry")}"></iframe>
      <script>window.onmessage = event => { document.title += "-" + event.data; next.focus() }</script>`);
    await call("agent_browser_open", { url });
    const tree = textOf(await call("agent_browser_snapshot", { compact: true }));
    const ref = /textbox "Topic".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const answer = await call("agent_browser_fill", { selector: "@" + ref, text: "lakes" });
    expect(answer.isError, textOf(answer)).not.toBe(true);
    await expect.poll(async () => textOf(await call("agent_browser_eval", { script: 'document.title + "/" + next.value' }))).toBe('"Ready-done/keep"');
  }, 30_000);

  run.each([
    { method: "Input.insertText", text: "First" },
    { method: "Input.dispatchKeyEvent", text: "" },
  ])("stops further input after a fill loses the $method reply", async ({ method, text }) => {
    const url = fx.page("/fill-no-reply", '<input id="topic" value="old">');
    await call("agent_browser_open", { url });
    const send = CdpSession.prototype.send;
    let dropped = false;
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, name, params, options) {
      const answer = await send.call(this, name, params, options);
      if (!dropped && name === method) {
        dropped = true;
        throw new DriverError("timeout", "No input reply.", { method, unanswered: true });
      }
      return answer;
    });
    try {
      const result = await call("agent_browser_fill", { selector: "#topic", text });
      const interrupted = fixture.runtime.interrupted(fixture.session);
      const second = await call("agent_browser_fill", { selector: "#topic", text: "Second" });
      expect(dropped).toBe(true);
      expect(textOf(result)).toContain("may already have taken effect");
      expect(interrupted).toBe(true);
      expect(textOf(second)).toContain("This call did not run");
      expect(textOf(await call("agent_browser_eval", { script: "topic.value" }))).toBe(JSON.stringify(text));
    } finally {
      intercept.mockRestore();
    }
  }, 30_000);

  run("allows another fill after a read times out before dispatch", async () => {
    const url = fx.page("/fill-read-timeout", '<input id="topic" value="old">');
    await call("agent_browser_open", { url });
    const send = CdpSession.prototype.send;
    let dropped = false;
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, method, params, options) {
      if (!dropped && method === "DOM.resolveNode") {
        dropped = true;
        throw new DriverError("timeout", "No read reply.", { method, unanswered: true });
      }
      return send.call(this, method, params, options);
    });
    try {
      const first = await call("agent_browser_fill", { selector: "#topic", text: "Wrong" });
      expect(textOf(first)).toContain("No read reply.");
      expect(fixture.runtime.interrupted(fixture.session)).toBe(false);
      expect(textOf(await call("agent_browser_eval", { script: "topic.value" }))).toBe('"old"');
      const second = await call("agent_browser_fill", { selector: "#topic", text: "Right" });
      expect(second.isError, textOf(second)).not.toBe(true);
    } finally {
      intercept.mockRestore();
    }
  }, 30_000);

  run("refuses an indexed fill when the current page cannot be confirmed", async () => {
    const url = fx.page("/fill-no-page", '<input id="topic" aria-label="Topic" value="keep">');
    const tree = textOf(await call("agent_browser_open", { url }));
    const ref = /textbox "Topic".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const read = vi.spyOn(BrowserSteps.prototype, "observePage").mockRejectedValueOnce(new Error("Page unavailable"));
    try {
      const result = await call("agent_browser_fill", { selector: "@" + ref, text: "Wrong" });
      expect(result.isError, textOf(result)).toBe(true);
      expect(textOf(result)).toMatch(/fresh snapshot/iu);
      expect(textOf(await call("agent_browser_eval", { script: "topic.value" }))).toBe('"keep"');
    } finally {
      read.mockRestore();
    }
  }, 30_000);

  run("keeps a full selection through input handlers and reports a field limit without echoing the text", async () => {
    const url = fx.page("/selected-fill", `<!doctype html>
      <input id="topic" value="old" onbeforeinput="this.setSelectionRange(1,1)">
      <input id="short" maxlength="4">`);
    await call("agent_browser_open", { url });
    const replaced = await call("agent_browser_fill", { selector: "#topic", text: "lakes" });
    expect(replaced.isError, textOf(replaced)).not.toBe(true);
    const limit = await call("agent_browser_fill", { selector: "#short", text: "mountains" });
    expect(limit.isError, textOf(limit)).not.toBe(true);
    expect(textOf(limit)).toContain("value_truncated");
    expect(textOf(limit)).not.toContain("mountains");
    const fields = await call("agent_browser_eval", { script: "[topic.value, short.value]" });
    expect(JSON.parse(textOf(fields))).toEqual(["lakes", "moun"]);
  }, 30_000);

  run("binds shadow form selectors to the matching field and refuses a second match", async () => {
    const url = fx.page("/form-component", `<!doctype html><title>Ready</title><main id="host"></main><script>
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<input id="name" aria-label="Name"><textarea id="note" aria-label="Note"></textarea><select id="choice" aria-label="Plan"><option>Basic</option><option>Plus</option></select><input type="checkbox" id="news" aria-label="Updates">';
    </script>`);
    await call("agent_browser_open", { url });
    const result = await call(SCRIPT_TOOL, { script: 'await page.fill("#name", "Ada"); await page.type("#note", "No rush"); await page.select("#choice", ["Plus"]); await page.check("#news")', view: false });
    expect(result.isError, textOf(result)).not.toBe(true);
    const read = (script: string) => call("agent_browser_eval", { script }).then(textOf);
    expect(await read('Array.from(root.children,e=>e.type==="checkbox"?e.checked:e.value).join("|")')).toBe('"Ada|No rush|Plus|true"');
    await read('document.body.insertAdjacentHTML("beforeend", `<input id="name">`)');
    const refused = await call("agent_browser_fill", { selector: "#name", text: "Wrong" });
    expect(refused.isError, textOf(refused)).toBe(true);
    expect(await read('document.querySelector("#name").value + root.querySelector("#name").value')).toBe('"Ada"');
  }, 60_000);

  run("verifies the target with explicit primary click defaults", async () => {
    const url = fx.page("/defaults", `<!doctype html><title>Ready</title>
      <button id="pay" onmouseenter="this.textContent='Subscribe'" onpointerdown="document.title='Pressed'">Preview</button>`);
    await call("agent_browser_open", { url });
    const answer = await call("agent_browser_click", { selector: "#pay", button: "left", human: false, newTab: false });
    expect(answer.isError, textOf(answer)).toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
  }, 60_000);

  run("refuses a recycled row and a menu item that changes on entry", async () => {
    const url = fx.page("/recycle", `<title>Ready</title><table><tr><td id="account">Birch</td>
      <td><button>Open invoice</button></td></tr></table>
      <div role="menu"><div role="menuitem" id="entry" onmouseenter="this.textContent='Delete'">Preview</div></div>
      <script>document.addEventListener("pointerdown", () => document.title="Pressed", true)</script>`);
    const page = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Open invoice".*?ref=(e\d+)/u.exec(page)?.[1];
    expect(ref, page).toBeTruthy();
    await call("agent_browser_eval", { script: 'account.textContent="Maple"' });
    for (const selector of ["@" + ref, "#entry"]) {
      const result = await call("agent_browser_click", { selector });
      expect(result.isError, textOf(result)).toBe(true);
    }
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready"');
  }, 60_000);

  run("requires one target in a repeated row and keeps the right ref usable after a refusal", async () => {
    const rows = ["Aurora", "Birch", "Cedar"].map((name) =>
      `<tr><td>${name}</td><td><button class="open" onpointerdown="document.title+='${name}'">Open</button></td></tr>`);
    const url = fx.page("/target-rows", `<title>Log</title><table>${rows.join("")}</table>`);
    const page = textOf(await call("agent_browser_open", { url }));
    const ref = /button "Open" \[ref=(e\d+)\] hint="in:Birch"/u.exec(page)?.[1];
    expect(ref, page).toBeTruthy();
    for (const selector of [".open", "xpath=//button", "text=Open"]) {
      const result = await call("agent_browser_click", { selector });
      expect(result.isError, textOf(result)).toBe(true);
      expect(textOf(result)).toMatch(/multiple.*@e/iu);
    }
    const script = await call(SCRIPT_TOOL, { script: 'await page.click("text=Open")', view: false });
    expect(script.isError, textOf(script)).toBe(true);
    expect(textOf(script)).toMatch(/multiple.*@e/iu);
    const clicked = await call("agent_browser_click", { selector: `@${ref}` });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogBirch"');
  }, 120_000);

  run("binds CSS and text inside open shadow roots and refuses duplicates outside", async () => {
    const url = fx.page("/component", `<title>Log</title><div id="host"></div><script>
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<button id="inside">Open&nbsp;invoice</button>';
      root.querySelector("button").onpointerdown = () => document.title += "A";
    </script>`);
    await call("agent_browser_open", { url });
    const selector = 'text="Open invoice"';
    const first = await call("agent_browser_click", { selector });
    expect(first.isError, textOf(first)).not.toBe(true);
    const script = await call(SCRIPT_TOOL, { script: 'await page.click("#inside")', view: false });
    expect(script.isError, textOf(script)).not.toBe(true);
    await call("agent_browser_eval", { script: `document.body.insertAdjacentHTML("beforeend", '<button onpointerdown="document.title+=1">Open invoice</button>')` });
    for (const value of ["button", selector]) {
      const one = await call("agent_browser_click", { selector: value });
      expect(one.isError, textOf(one)).toBe(true);
      const many = await call(SCRIPT_TOOL, { script: `await page.click(${JSON.stringify(value)})`, view: false });
      expect(many.isError, textOf(many)).toBe(true);
    }
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogAA"');
  }, 60_000);

  run("checks a ref again after pointer entry before any button press", async () => {
    for (const change of ["target.hidden=true", "target.disabled=true", "target.remove()", "target.style.left='300px'"]) {
      const url = fx.page("/hover", `<title>Log</title><style>
        button { position:absolute; left:80px; top:80px; width:150px; height:50px }
        </style><button onpointerdown="document.title+='Wrong'">Other</button>
        <button id="target" onmouseenter="${change}" onpointerdown="document.title+='Right'">Open</button>`);
      const page = textOf(await call("agent_browser_open", { url }));
      const ref = /button "Open" \[ref=(e\d+)\]/u.exec(page)?.[1];
      expect(ref, page).toBeTruthy();
      const answer = await call("agent_browser_click", { selector: `@${ref}` });
      const moved = change.includes("left");
      expect(textOf(await call("agent_browser_eval", { script: "document.title" })), change).toBe(moved ? '"LogRight"' : '"Log"');
      expect(!!answer.isError, textOf(answer)).toBe(!moved);
    }
  }, 60_000);

  run("uses only a verified part of an obstructed button and never presses a nested action", async () => {
    const style = "<style>#target{display:block;position:absolute;left:80px;top:50px;width:180px;height:50px} #other{position:absolute;top:0;left:50px;width:80px;height:50px}</style>";
    const record = `<script>document.addEventListener("pointerdown", e => document.title += e.isTrusted ? e.target.id : "untrusted")</script>`;
    const other = '<button id="other">Refund</button>';
    for (const [kind, control] of [
      ["nested", `<div role="button" aria-label="Open" id="target">Open${other}</div>`],
      ["covered", `<button id="target">Open</button>${other}<style>#other{left:130px;top:50px}</style>`],
      ["blocked", `<div role="button" aria-label="Open" id="target">Open${other}</div><style>#other{left:0;width:100%}</style>`],
    ]) {
      const page = textOf(await call("agent_browser_open", { url: fx.page("/nested", "<title>Log</title>" + style + record + control) }));
      const ref = /button "Open" \[ref=(e\d+)\]/u.exec(page)?.[1];
      expect(ref, page).toBeTruthy();
      const clicked = await call("agent_browser_click", { selector: `@${ref}` });
      expect(textOf(await call("agent_browser_eval", { script: "document.title" })), kind).toBe(kind === "blocked" ? '"Log"' : '"Logtarget"');
      expect(!!clicked.isError, textOf(clicked)).toBe(kind === "blocked");
    }
  }, 60_000);

  run("checks the frame owner before pressing inside a cross-site iframe", async () => {
    fx.page("/frame-button", '<button style="width:200px;height:50px" onpointerdown="parent.postMessage(1,`*`)">Open</button>');
    for (const blocked of [true, false]) {
      const url = fx.page("/frame-page", `<title>Log</title>
        <iframe src="${fx.crossSiteUrl("/frame-button")}"></iframe>
        <button style="position:absolute;top:0;left:0;height:100px;width:${blocked ? 320 : 30}px">Other</button>
        <script>addEventListener("message", () => document.title+="X")</script>`);
      const page = textOf(await call("agent_browser_open", { url }));
      const ref = /button "Open" \[ref=(e\d+)\]/u.exec(page)?.[1];
      expect(ref, page).toBeTruthy();
      const clicked = await call("agent_browser_click", { selector: `@${ref}` });
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe(blocked ? '"Log"' : '"LogX"');
      expect(!!clicked.isError, textOf(clicked)).toBe(blocked);
    }
  }, 60_000);

  for (const [origin, change] of [["same", "replacement"], ["same", "destination"], ["cross", "destination"], ["cross", "replacement"]]) {
    run(`checks for a changed ${change === "destination" ? "form action" : "button"} in a ${origin}-site frame before pressing`, async () => {
      const path = "/child-" + origin + "-" + change;
      const child = fx.page(path, `<!doctype html><form action="/save"><button id="send">Continue</button></form>
        <script>
          const presses = [];
          for (const name of ["pointerdown", "click"]) addEventListener(name, event => presses.push([name, event.isTrusted]));
          addEventListener("submit", event => event.preventDefault());
          addEventListener("message", event => {
            if (event.source !== parent) return;
            if (event.data === "change") {
              const button = document.querySelector("button");
              if ("${change}" === "destination") button.form.action = "/remove";
              else button.replaceWith(button.cloneNode(true));
            }
            parent.postMessage(window[Symbol.for("omb.snapshot.nodes")] === undefined ? presses : "exposed", "*");
          });
        </script>`);
      const src = origin === "cross" ? fx.crossSiteUrl(path) : child;
      const url = fx.page(path + "-owner", `<iframe title="Edit" src="${src}"></iframe>`);
      const read = async (message: string) => {
        const script = `new Promise(resolve => {
          const child = document.querySelector("iframe").contentWindow;
          addEventListener("message", event => { if (event.source === child) resolve(event.data); }, { once: true });
          child.postMessage("${message}", "*");
        })`;
        const answer = await call("agent_browser_eval", { script });
        expect(answer.isError, textOf(answer)).not.toBe(true);
        return JSON.parse(textOf(answer));
      };
      const selector = (text: string) => {
        const ref = /button "Continue".*?ref=(e\d+)/u.exec(text)?.[1];
        expect(ref, text).toBeTruthy();
        return "@" + ref;
      };
      const original = selector(textOf(await call("agent_browser_open", { url })));
      expect(await read("change")).toEqual([]);
      const stale = await call("agent_browser_click", { selector: original });
      expect(await read("verify")).toEqual([]);
      expect(stale.isError, textOf(stale)).toBe(true);
      const current = selector(textOf(await call("agent_browser_snapshot", { compact: true })));
      const fresh = await call("agent_browser_click", { selector: current });
      expect(fresh.isError, textOf(fresh)).not.toBe(true);
      expect(await read("verify")).toEqual([["pointerdown", true], ["click", true]]);
    }, 30_000);
  }

  run("finds a closed shadow frame beside an empty sibling frame", async () => {
    const src = fx.page("/closed-child", '<button id="review" onclick="parent.document.title=1">Review</button>');
    const html = '<iframe title="Empty"></iframe><div id="box"></div><script>' +
      'const frame = document.createElement("iframe");frame.title="Invoices";frame.src=' + JSON.stringify(src) + ';' +
      'box.attachShadow({mode:"closed"}).append(frame)</script>';
    await call("agent_browser_open", { url: fx.page("/closed-parent", html) });
    const tree = textOf(await call("agent_browser_snapshot", { compact: true }));
    const ref = /button "Review".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const result = await call("agent_browser_click", { selector: "@" + ref });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"1"');
  }, 30_000);

  run("distinguishes matching controls in frames with the same title after they move", async () => {
    const source = (name: string) => fx.page("/frame-" + name, `<button onpointerdown="if(event.isTrusted)parent.document.title+='${name}'">Edit</button>`);
    const url = fx.page("/frame-pair", `<title>Log</title><body style="display:flex">
      <iframe title="Entry" src="${source("A")}"></iframe><iframe title="Entry" src="${source("B")}"></iframe>`);
    const page = textOf(await call("agent_browser_open", { url }));
    const refs = Array.from(page.matchAll(/button "Edit" \[ref=(e\d+)\]/gu), m => "@" + m[1]);
    expect(refs, page).toHaveLength(2);
    const moved = await call("agent_browser_eval", { script: `(() => {
      const [a, b] = document.querySelectorAll("iframe");
      b.style.order = "-1";
      return b.getBoundingClientRect().x < a.getBoundingClientRect().x;
    })()` });
    expect(textOf(moved)).toBe("true");
    const clicked = await call("agent_browser_click", { selector: refs[1] });
    expect(clicked.isError, textOf(clicked)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogB"');
  }, 30_000);

  run("keeps frame and closed shadow references tied to their controls during the final checks", async () => {
    const after = BrowserSteps.prototype.after;
    const frame = (cross: boolean) => {
      const path = "/order-frame-" + cross;
      const src = fx.page(path, `<button id="pick">Open invoice</button><script>
        addEventListener("message", e => {
          if (e.source !== parent || e.data !== "replace") return;
          pick.replaceWith(pick.cloneNode(true));
          parent.postMessage("changed", "*");
        });
        addEventListener("pointerdown", e => {
          if (e.isTrusted) parent.postMessage("pressed", "*");
        });
      </script>`);
      return fx.page("/order-page-" + cross, `<title>Ready</title>
        <iframe id="orders" title="Orders" src="${cross ? fx.crossSiteUrl(path) : src}"></iframe>
        <script>
          addEventListener("message", e => {
            if (e.source === orders.contentWindow && e.data === "pressed") document.title += " pressed";
          });
          window.changeOrder = () => new Promise(resolve => {
            addEventListener("message", e => { if (e.source === orders.contentWindow && e.data === "changed") resolve(true); });
            orders.contentWindow.postMessage("replace", "*");
          });
        </script>`);
    };
    const panel = fx.page("/order-panel", `<title>Ready</title><div id="orders"></div>
      <script>
        const root = orders.attachShadow({ mode: "closed" });
        root.innerHTML = '<form action="/first"><button>Open invoice</button></form>';
        root.addEventListener("submit", e => { e.preventDefault(); document.title = new URL(e.target.action).pathname; });
        window.changeOrder = () => {
          root.querySelector("form").setAttribute("action", "/second");
          return true;
        };
      </script>`);
    const title = async () => textOf(await call("agent_browser_eval", { script: "document.title" }));
    const invoice = (tree: string) => {
      const ref = /button "Open invoice".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      return { selector: "@" + ref };
    };
    for (const url of [panel, frame(false), frame(true)]) for (const open of [true, false]) {
      if (!open) await call("agent_browser_open", { url });
      let replaced = false;
      const finishing = vi.spyOn(BrowserSteps.prototype, "after").mockImplementationOnce(async function (this: BrowserSteps, ...args) {
        const reply = await relayCommand(fixture.spec, fixture.session, { action: "evaluate", script: "changeOrder()" }, 5_000);
        replaced = reply.data?.result === true;
        return after.apply(this, args);
      });
      let tree: string;
      try {
        tree = textOf(open ? await call("agent_browser_open", { url }) : await call("agent_browser_snapshot", {}));
        expect(replaced).toBe(true);
      } finally {
        finishing.mockRestore();
      }
      const stale = await call("agent_browser_click", invoice(tree));
      expect(stale.isError, textOf(stale)).toBe(true);
      expect(textOf(stale)).toMatch(/fresh snapshot/iu);
      expect(await title()).toBe('"Ready"');
      const updated = textOf(await call("agent_browser_snapshot", {}));
      const fresh = await call("agent_browser_click", invoice(updated));
      expect(fresh.isError, textOf(fresh)).not.toBe(true);
      await expect.poll(title).toBe(url === panel ? '"/second"' : '"Ready pressed"');
    }
  }, 60_000);

  run("refreshes an early snapshot if the host page finishes loading during the frame check", async () => {
    let armed = false;
    let loaded = false;
    let requests = 0;
    let snapshots = 0;
    const first = Promise.withResolvers<void>();
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      if (!armed) return relayCommand(spec, session, command, ms);
      if (command.action === "navigate") {
        requests++;
        const result = await relayCommand(spec, session, { ...command, waitUntil: "none" }, ms);
        await expect.poll(async () => {
          const page = await relayCommand(spec, session, { action: "evaluate", script: "window.childReady && document.readyState" }, ms);
          return page.data?.result;
        }).toBe("interactive");
        return result;
      }
      if (command.action === "tab_list" && !snapshots) {
        await Promise.race([first.promise, new Promise(resolve => setTimeout(resolve, 1_500))]);
      }
      const result = await relayCommand(spec, session, command, ms);
      if (command.action === "snapshot" && ++snapshots === 1) first.resolve();
      return result;
    });
    const send = CdpSession.prototype.send;
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, method, params, options) {
      const answer = await send.call(this, method, params, options);
      if (armed && snapshots === 1 && !loaded && method === "Runtime.callFunctionOn" && params?.serializationOptions) {
        const result = await relayCommand(host.spec, host.session, { action: "waitforloadstate", state: "load", timeout: 5_000 }, 6_000);
        loaded = result.success;
      }
      return answer;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/warm", "<title>Ready</title>") });
      host.fx.page("/invoice", "<button>Other report</button>");
      host.fx.route("/chart.svg", { type: "image/svg+xml", delayMs: 1200, body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
      const url = host.fx.page("/summary", `<title>Summary</title>
        <iframe src="/invoice" title="Reports" onload="window.childReady = true"></iframe><img src="/chart.svg">
        <script>addEventListener("load", () => {
          const button = document.createElement("button");
          button.textContent = "Use report";
          button.onclick = e => { if (e.isTrusted) document.title = "Selected"; };
          document.body.append(button);
        })</script>`);
      armed = true;
      const opened = await host.call("agent_browser_open", { url });
      armed = false;
      expect(loaded, textOf(opened)).toBe(true);
      expect(requests).toBe(1);
      expect(host.fx.requests.filter(r => r.endsWith("/summary"))).toHaveLength(1);
      expect(snapshots).toBe(2);
      const ref = /button "Use report".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
      expect(ref, textOf(opened)).toBeTruthy();
      const clicked = await host.call("agent_browser_click", { selector: "@" + ref });
      expect(clicked.isError, textOf(clicked)).not.toBe(true);
      expect(textOf(await host.call("agent_browser_eval", { script: "document.title" }))).toBe('"Selected"');
    } finally {
      armed = false;
      first.resolve();
      intercept.mockRestore();
      await host.close();
    }
  }, 60_000);

  run.each([
    { role: "button", before: true, icon: false, list: false }, { role: "button", before: false, icon: false, list: false },
    { role: "textbox", before: true, icon: false, list: false }, { role: "textbox", before: false, icon: false, list: false },
    { role: "button", before: false, icon: true, list: false },
    { role: "button", before: false, icon: false, list: true },
    { role: "button", before: true, icon: false, list: true },
  ])("checks a changing page $role (before snapshot = $before, icon = $icon, list = $list)", async ({ role, before, icon, list }) => {
    const indexed = Promise.withResolvers<void>();
    let armed = false;
    let ready = false;
    let changed = false;
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      if (!armed || command.action !== "snapshot") return relayCommand(spec, session, command, ms);
      const result = before ? undefined : await relayCommand(spec, session, command, ms);
      await Promise.race([indexed.promise, new Promise<void>(resolve => setTimeout(resolve, 1_500))]);
      armed = false;
      const ack = await relayCommand(spec, session, { action: "evaluate", script: "changeReport()" }, 5_000);
      changed = ack.data?.result === true;
      return result ?? relayCommand(spec, session, command, ms);
    });
    const send = CdpSession.prototype.send;
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, method, params, options) {
      const answer = await send.call(this, method, params, options);
      const result = answer as { result?: { value?: { counts?: unknown }; deepSerializedValue?: { value?: { value?: unknown }[] } } };
      if (armed && method === "Runtime.evaluate") {
        if (typeof result.result?.deepSerializedValue?.value?.[0]?.value === "string") ready = true;
        if (result.result?.value?.counts || (before && ready)) {
          ready = true;
          indexed.resolve();
        }
      }
      return answer;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/warm-report", "<title>Ready</title>") });
      const control = icon ? '<button><span role="img" aria-label="Open report"></span></button>' :
        role === "button" ? "<button>Report</button>" : "<input>";
      const labels = !list ? "" : before
        ? Array.from({ length: 600 }, (_, i) => '<button>Row ' + i + '</button>').join("")
        : "<span>Record</span> ".repeat(80);
      const url = host.fx.page("/report", `<title>Ready</title>${labels}<div id="report"></div><script>
        const area = ${before ? "report" : 'report.attachShadow({ mode: "closed" })'};
        area.innerHTML = '<form action="/one">${control}</form>';
        const target = area.querySelector("input,button");
        if (!${icon}) target.setAttribute("aria-label", "${before ? "Old report" : "Open report"}");
        window.changeReport = () => {
          if (${before}) target.setAttribute("aria-label", "Open report");
          target.form.action = "/two";
          return true;
        };
        for (const type of ["pointerdown", "click", "input"]) {
          target.addEventListener(type, event => {
            if (type === "click") event.preventDefault();
            if (event.isTrusted) document.title += ":" + type + new URL(target.form.action).pathname + target.value;
          });
        }
      </script>`);
      const act = (view: string) => {
        const ref = /(?:button|textbox) "Open report".*?ref=(e\d+)/u.exec(view)?.[1];
        expect(ref, view).toBeTruthy();
        const selector = "@" + ref;
        return role === "button" ? host.call("agent_browser_click", { selector }) : host.call("agent_browser_fill", { selector, text: "42" });
      };
      const title = async () => textOf(await host.call("agent_browser_eval", { script: "document.title" }));
      armed = true;
      const opened = await host.call("agent_browser_open", { url });
      expect(ready && changed, textOf(opened)).toBe(true);
      let answer = await act(textOf(opened));
      if (!before) {
        expect(answer.isError, textOf(answer)).toBe(true);
        expect(textOf(answer)).toMatch(/fresh snapshot/iu);
        expect(await title()).toBe('"Ready"');
        answer = await act(textOf(await host.call("agent_browser_snapshot", {})));
      }
      expect(answer.isError, textOf(answer)).not.toBe(true);
      expect(await title()).toBe(role === "button" ? '"Ready:pointerdown/two:click/two"' : '"Ready:input/two42"');
    } finally {
      armed = false;
      indexed.resolve();
      intercept.mockRestore();
      await host.close();
    }
  }, 60_000);

  run.each([
    "document indexing", "the snapshot reply", "snapshot preparation", "a frame reload",
    "a field rename", "a large snapshot reply", "a nearby rename", "a menu update", "an icon update",
    "a long list update", "a third frame update", "a cross-site frame update", "a matching frame rename",
  ])("checks a closed frame action that changes during %s", async phase => {
    const snapshot = Promise.withResolvers<void>();
    const indexed = Promise.withResolvers<void>();
    const reload = phase === "a frame reload";
    const rename = phase === "a field rename";
    const neighbor = phase === "a nearby rename";
    const menu = phase === "a menu update";
    const matching = phase === "a matching frame rename";
    const prior = rename || reload || matching || phase === "snapshot preparation";
    const duringIndex = phase === "document indexing";
    let armed = false;
    let observed = false;
    let changed = false;
    const wait = (job: Promise<void>) => Promise.race([job, new Promise<void>(resolve => setTimeout(resolve, 1_500))]);
    async function changeReport() {
      armed = false;
      const ack = await relayCommand(host.spec, host.session, { action: "evaluate", script: "changeReport()" }, 5_000);
      changed = ack.data?.result === true;
    }
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      if (armed && duringIndex && !observed && command.action === "tab_list") await wait(snapshot.promise);
      if (armed && (prior || neighbor) && command.action === "snapshot") {
        await wait(indexed.promise);
        if (neighbor) {
          const ack = await relayCommand(spec, session, { action: "evaluate", script: "changeReport('rename')" }, 5_000);
          expect(ack.data?.result).toBe(true);
        } else {
          await changeReport();
        }
      }
      const result = await relayCommand(spec, session, command, ms);
      if (armed && command.action === "snapshot") {
        observed = result.success;
        snapshot.resolve();
        if (!duringIndex) {
          await wait(indexed.promise);
          await changeReport();
        }
      }
      return result;
    });
    const send = CdpSession.prototype.send;
    const intercept = vi.spyOn(CdpSession.prototype, "send").mockImplementation(async function (this: CdpSession, method, params, options) {
      const answer = await send.call(this, method, params, options);
      const result = answer as { result?: { value?: { counts?: unknown; actions?: unknown } } };
      if (armed && result.result?.value?.counts) {
        if (Array.isArray(result.result.value.actions)) indexed.resolve();
        if (observed && duringIndex) await changeReport();
      }
      return answer;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/warm-frame", "<title>Ready</title>") });
      const links = phase === "a large snapshot reply" ? Array.from({ length: 32 }, (_, i) => `<a href="#${i}">Record ${i}</a>`).join(" ") : "";
      const extra = neighbor ? '<input aria-label="Old code">' :
        menu ? "<label>Month<select><option>April</option><option>May</option></select></label>" : "";
      const caption = phase === "an icon update" ? '<svg role="img" aria-label="Open report" width="24" height="24"></svg>' :
        prior ? "Old report" : "Open report";
      const labels = phase === "a long list update" ? "<span>Record</span> ".repeat(80) : "";
      host.fx.page("/report", `${labels}<div id="widget"></div><script>
        const root = widget.attachShadow({ mode: "closed" });
        root.innerHTML = '<form action="/one">${rename ? '<input aria-label="Old number">' :
          `<button>${caption}</button>`}</form>${links}${extra}';
        addEventListener("message", event => {
          if (event.source !== parent) return;
          if (event.data === "rename") {
            root.querySelector("input").setAttribute("aria-label", "New code");
          } else if (event.data === "switch") {
            root.querySelector("form").action = "/two";
            if (${rename}) root.querySelector("input").setAttribute("aria-label", "Report number");
            else if (${prior}) root.querySelector("button").textContent = "Open report";
          } else return;
          parent.postMessage("changed", "*");
        });
        root.addEventListener("input", event => {
          if (event.isTrusted && event.target.value === "42") parent.postMessage("42", "*");
        });
        root.addEventListener("submit", event => {
          event.preventDefault();
          parent.postMessage(new URL(event.target.action).pathname, "*");
        });
      </script>`);
      host.fx.page("/replacement", `<button onclick="parent.postMessage('/two', '*')">Open report</button>`);
      host.fx.page("/note", "<p>Note</p>");
      const sibling = phase === "a cross-site frame update" ?
        `src="${host.fx.crossSiteUrl("/note")}"` : phase === "a third frame update" ? 'srcdoc="Note"' : "";
      const siblings = matching ? `<iframe title="Reports" src="${host.fx.crossSiteUrl("/replacement")}"></iframe>` :
        sibling ? `<iframe title="Note" ${sibling}></iframe><iframe title="Tip" ${sibling}></iframe>` : "";
      const url = host.fx.page("/reports", `<title>Ready</title><button>Account</button>${siblings}
        <iframe id="reports" title="Reports" src="${host.fx.crossSiteUrl("/report")}"></iframe>
        <script>
          addEventListener("message", event => {
            if (event.source === reports.contentWindow && event.data !== "changed") document.title += event.data;
          });
          window.changeReport = (action = "switch") => new Promise(resolve => {
            if (${reload}) {
              reports.onload = () => resolve(true);
              reports.src = ${JSON.stringify(host.fx.crossSiteUrl("/replacement"))};
              return;
            }
            addEventListener("message", e => { if (e.source === reports.contentWindow && e.data === "changed") resolve(true); });
            reports.contentWindow.postMessage(action, "*");
          });
        </script>`);
      const report = (view: string) => {
        const ref = [...view.matchAll(/button "Open report".*?ref=(e\d+)/gu)].at(-1)?.[1];
        expect(ref, view).toBeTruthy();
        return { selector: "@" + ref };
      };
      armed = true;
      const opened = await host.call("agent_browser_open", { url });
      expect(changed, textOf(opened)).toBe(true);
      if (neighbor) expect(textOf(opened)).toContain('textbox "New code"');
      if (rename) {
        const ref = /textbox "Report number".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
        expect(ref, textOf(opened)).toBeTruthy();
        const filled = await host.call("agent_browser_fill", { selector: "@" + ref, text: "42" });
        expect(filled.isError, textOf(filled)).not.toBe(true);
        await expect.poll(async () => textOf(await host.call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready42"');
        return;
      }
      const first = await host.call("agent_browser_click", report(textOf(opened)));
      if (prior) {
        expect(first.isError, textOf(first)).not.toBe(true);
      } else {
        expect(first.isError, textOf(first)).toBe(true);
        expect(textOf(first)).toMatch(/fresh snapshot/iu);
        const view = await host.call("agent_browser_snapshot", {});
        const fresh = await host.call("agent_browser_click", report(textOf(view)));
        expect(fresh.isError, textOf(fresh)).not.toBe(true);
      }
      await expect.poll(async () => textOf(await host.call("agent_browser_eval", { script: "document.title" }))).toBe('"Ready/two"');
    } finally {
      armed = false;
      snapshot.resolve();
      indexed.resolve();
      intercept.mockRestore();
      await host.close();
    }
  }, 60_000);

  run.each(["local", "cross-site", "alternating", "many siblings", "active siblings"])("follows the referenced frame with the %s layout", async layout => {
    const host = await startAgentBrowserFixture();
    try {
      const content = host.fx.page("/billing", `<form action="/submit">
        <input aria-label="Invoice"><button>Save invoice</button></form>
        <script>
          const form = document.querySelector("form");
          form.addEventListener("submit", event => event.preventDefault());
          for (const type of ["pointerdown", "click", "input"]) {
            form.addEventListener(type, event => top.postMessage([type, event.isTrusted, event.target.value], "*"));
          }
          addEventListener("message", event => {
            if (event.source !== parent || event.data !== "update") return;
            form.action = "/delete";
            top.postMessage("updated", "*");
          });
        </script>`);
      const outer = (path: string, url: string) => host.fx.page(path, `<style>body{margin:0}</style>
        <iframe title="Billing" width="320" height="100" src="${url}"></iframe>
        <script>onmessage = event => { if (event.source === parent) frames[0].postMessage(event.data, "*"); };</script>`);
      let target = layout === "local" ? content : host.fx.crossSiteUrl("/billing");
      if (layout !== "many siblings" && layout !== "active siblings") target = outer("/account", target);
      if (layout === "alternating") {
        outer("/portal", target);
        target = host.fx.crossSiteUrl("/portal");
      }
      const siblings = layout === "active siblings" ? Array.from({ length: 15 }, (_, i) =>
        `<iframe title="Group ${i}" srcdoc="<button>Note ${i}</button>" width="35" height="32"></iframe>`).join("") :
        layout === "many siblings" ? '<iframe srcdoc="Note" width="24" height="12"></iframe>'.repeat(12) : "";
      const url = host.fx.page("/book", `<title>Account</title>${siblings}
        <iframe title="Invoices" id="invoices" width="400" height="180" src="${target}"></iframe>
        <script>
          window.actions = [];
          onmessage = event => {
            if (event.data === "updated") window.updated = true;
            else if (Array.isArray(event.data)) actions.push(event.data);
          };
        </script>`);
      const opened = await host.call("agent_browser_open", { url });
      const input = /textbox "Invoice".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
      const save = /button "Save invoice".*?ref=(e\d+)/u.exec(textOf(opened))?.[1];
      expect(input && save, textOf(opened)).toBeTruthy();
      const evaluate = async (script: string) => textOf(await host.call("agent_browser_eval", { script }));
      const result = await host.call("agent_browser_fill", { selector: "@" + input, text: "B42" });
      expect(result.isError, textOf(result)).not.toBe(true);
      const first = await host.call("agent_browser_click", { selector: "@" + save });
      expect(first.isError, textOf(first)).not.toBe(true);
      const expected = [["input", true, "B42"], ["pointerdown", true, ""], ["click", true, ""]];
      const actions = async () => JSON.parse(await evaluate("actions"));
      await expect.poll(actions).toEqual(expected);
      await evaluate("invoices.contentWindow.postMessage('update', '*')");
      await expect.poll(() => evaluate("window.updated === true")).toBe("true");
      const stale = await host.call("agent_browser_click", { selector: "@" + save });
      expect(stale.isError, textOf(stale)).toBe(true);
      const edit = await host.call("agent_browser_fill", { selector: "@" + input, text: "Other" });
      expect(edit.isError, textOf(edit)).toBe(true);
      expect(await actions()).toEqual(expected);
    } finally {
      await host.close();
    }
  }, 60_000);

  run("ignores replacement buttons and actions renamed between observation and press", async () => {
    const button = '<button id="send" onpointerdown="document.title+=1">Send</button>';
    const replacement = `send.outerHTML='${button}'`;
    for (const [when, change, via] of [
      ["before", replacement, "ref"],
      ["before", 'send.textContent = "Delete"', "ref"],
      ["enter", replacement, "ref"],
      ["enter", replacement, "css"],
      ["enter", replacement, "script"],
      ["enter", 'send.setAttribute("aria-label", "Delete")', "ref"],
      ["enter", 'send.textContent = "Delete"', "css"],
    ] as const) {
      await fixture.resetMouse();
      const url = fx.page("/replacement", `<title>Log</title>${button}<script>${when === "enter" ? `send.onmouseenter=()=>{${change}}` : ""}</script>`);
      const page = textOf(await call("agent_browser_open", { url }));
      const ref = /button "Send" \[ref=(e\d+)\]/u.exec(page)?.[1];
      expect(ref, page).toBeTruthy();
      if (when === "before") await call("agent_browser_eval", { script: change });
      const clicked = via === "script" ? await call(SCRIPT_TOOL, { script: 'await page.click("#send")', view: false })
        : await call("agent_browser_click", { selector: via === "ref" ? `@${ref}` : "#send" });
      expect(textOf(await call("agent_browser_eval", { script: "document.title" })), when + via).toBe('"Log"');
      expect(clicked.isError, textOf(clicked)).toBe(true);
    }
  }, 60_000);

  run("keeps the intended ref when a different control takes its place during lookup", async () => {
    let selector = "";
    let change = "";
    let reads = 0;
    let changed = false;
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      const result = await relayCommand(spec, session, command, ms);
      if (command.action === "boundingbox" && command.selector === selector && result.success && ++reads === 1) {
        const ack = await relayCommand(spec, session, { action: "evaluate", script: change }, 5_000);
        changed = ack.data?.result === true;
      }
      return result;
    });
    try {
      await host.call("agent_browser_open", { url: host.fx.page("/start", "<title>Ready</title>") });
      const fields = '<input name="first" aria-label="Value" value="Old"><input name="second" aria-label="Value" value="Old">';
      for (const [tool, event, controls, text] of [
        ["click", "click", "<button></button><button>Other</button>", undefined],
        ["hover", "mouseover", '<a href="#report">View</a><a href="#erase">Erase</a>', undefined],
        ["fill", "input", fields, "New"],
        ["fill", "input", fields, ""],
      ] as const) {
        for (const remove of [false, true]) {
          await host.resetMouse();
          const url = host.fx.page(`/take-place-${tool}-${remove}-${text?.length ?? 0}`, `<style>
            main>*{position:absolute;top:60px;left:50px;width:140px;height:36px;display:block}
            main>*:last-child{left:250px}
          </style><main>${controls}</main><script>
            const first = document.querySelector("main").firstElementChild;
            const second = first.nextElementSibling;
            const events = [];
            addEventListener("${event}", e => {
              if (e.target === first || e.target === second) events.push([e.target === first, e.isTrusted]);
            }, true);
            window.swap = remove => {
              if (remove) first.remove();
              else first.style.left = "250px";
              second.style.left = "50px";
              return true;
            };
            window.log = () => ({ events, first: first.value, second: second.value });
          </script>`);
          const page = textOf(await host.call("agent_browser_open", { url }));
          const ref = /(?:button|textbox|link)(?: "[^"]*")? \[ref=(e\d+)\]/u.exec(page)?.[1];
          expect(ref, page).toBeTruthy();
          selector = "@" + ref;
          reads = 0;
          changed = false;
          change = "swap(" + remove + ")";
          const result = await host.call("agent_browser_" + tool, { selector, ...(text === undefined ? {} : { text }) });
          const log = JSON.parse(textOf(await host.call("agent_browser_eval", { script: "log()" })));
          expect(changed, tool).toBe(true);
          expect(reads, tool).toBeLessThanOrEqual(3);
          expect(log.events, tool).toEqual(remove ? [] : [[true, true]]);
          if (text !== undefined) expect([log.first, log.second]).toEqual([remove ? "Old" : text, "Old"]);
          expect(Boolean(result.isError), tool).toBe(remove);
        }
      }
    } finally {
      await host.close();
    }
  }, 60_000);

  run("rechecks a shifted target without pressing a replacement or a changed link", async () => {
    let update = "";
    let selector = "";
    let changed = false;
    let reads = 0;
    const host = await startAgentBrowserFixture(undefined, async (spec, session, command, ms) => {
      const result = await relayCommand(spec, session, command, ms);
      if (command.action === "boundingbox" && result.success && command.selector === selector && update && ++reads === 1) {
        const reply = await relayCommand(spec, session, { action: "evaluate", script: update }, 5_000);
        changed = reply.data?.result === true;
      }
      return result;
    });
    try {
      for (const [kind, control, change, accept] of [
        ["fraction", '<button id="view">View</button>', "", true],
        ["document", '<a href="#view">View</a>', "", true],
        ["twins", '<button>View</button>', 'target.nextElementSibling.style.left="50px";', true],
        ["frame", '<button>View</button>', 'target.nextElementSibling.style.left="50px";', true],
        ["removed", '<button>View</button>', 'target.nextElementSibling.style.left="50px"; target.remove();', false],
        ["destination", '<a href="#view">View</a>', "target.href='#other';", false],
        ["label", '<button id="view">View</button>', "target.textContent='Pay';", false],
        ["replacement", '<button id="view">View</button>', "target.replaceWith(target.cloneNode(true));", false],
      ] as const) {
        const route = "/shift-" + kind;
        const duplicate = kind === "twins" || kind === "removed" || kind === "frame";
        const content = '<main>' + control + `
          <button>${duplicate ? "View" : "Other"}</button></main>
          <style>main>*{position:absolute;top:40px;left:50px}main>:nth-child(2){left:320px}</style>
          <script>
            const target = document.querySelector("main").firstElementChild;
            for (const type of ["pointerdown", "click"]) addEventListener(type, e => {
              e.preventDefault();
              parent.document.title += e.isTrusted && e.target === target ? ":" + type : ":other";
            }, true);
          </script>`;
        const body = kind === "frame" ? `<iframe src="${host.fx.page(route + "-child", content)}"></iframe>` : content;
        const url = host.fx.page(route, "<title>Log</title>" + body);
        const page = textOf(await host.call("agent_browser_open", { url }));
        const ref = /(?:button|link) "View" \[ref=(e\d+)\]/u.exec(page)?.[1];
        expect(ref, page).toBeTruthy();
        selector = "@" + ref;
        reads = 0;
        changed = false;
        update = `(() => {
          const target = (window.frames[0] ?? window).document.querySelector("main").firstElementChild;
          target.style.transform = "translateX(${kind === "fraction" ? 0.72 : 96}px)";
          ${change}
          return true;
        })()`;
        const click = await host.call("agent_browser_click", { selector });
        update = "";
        expect(changed, kind).toBe(true);
        expect(reads, kind).toBeLessThanOrEqual(duplicate ? 3 : 2);
        expect(textOf(await host.call("agent_browser_eval", { script: "document.title" })), kind).toBe(accept ? '"Log:pointerdown:click"' : '"Log"');
        expect(Boolean(click.isError), kind).toBe(!accept);
      }
    } finally {
      await host.close();
    }
  }, 60_000);

  run("waits for delayed movement of a button's container before the first press", async () => {
    await fixture.resetMouse();
    const url = fx.page("/delayed", `<title>Log</title>
      <div id="panel" style="position:fixed;top:80px;left:40px;transition:transform 80ms 85ms">
        <button id="pay" onclick="document.title+=1">Pay</button>
      </div>
      <script>
        pay.onmouseenter=()=>{ panel.style.transform='translateX(180px)' };
        addEventListener("pointerdown", event=>{
          document.title += event.isTrusted && event.target===pay && pay.getBoundingClientRect().left>=219 ? "right" : "early";
        }, true);
      </script>`);
    await call("agent_browser_open", { url });
    const result = await call("agent_browser_click", { selector: '"Pay"' });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Logright1"');
  }, 30_000);

  run("waits for a longer slide and rechecks the action before pressing", async () => {
    for (const changed of [false, true]) {
      await fixture.resetMouse();
      const url = fx.page("/slide", `<title>Log</title>
        <div id="panel" style="position:fixed;top:80px;left:40px;transition:transform 700ms linear">
          <button id="pay" onclick="document.title+=1">Pay</button>
        </div>
        <script>
          pay.onpointerenter=()=>{
            panel.style.transform='translateX(180px)';
            if (${changed}) setTimeout(()=>{pay.textContent="Cancel"}, 430);
          };
          addEventListener("pointerdown", event=>{
            document.title += event.isTrusted && event.target===pay && pay.getBoundingClientRect().left>=219.9 ? "right" : "early";
          }, true);
        </script>`);
      const tree = textOf(await call("agent_browser_open", { url }));
      const ref = /button "Pay".*?ref=(e\d+)/u.exec(tree)?.[1];
      expect(ref, tree).toBeTruthy();
      const result = await call("agent_browser_click", { selector: "@" + ref });
      expect(!!result.isError, textOf(result)).toBe(changed);
      if (changed) expect(textOf(result)).toMatch(/changed/u);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe(changed ? '"Log"' : '"Logright1"');
    }
  }, 30_000);

  run("waits for delayed padding only when the button moves with its container", async () => {
    for (const fixed of [false, true]) {
      await fixture.resetMouse();
      const url = fx.page("/padding", `<!doctype html><title>Log</title>
        <div id="panel" style="position:fixed;top:80px;left:40px;transition:padding-left ${fixed ? '5s' : '170ms 340ms'}">
          <button id="pay" style="${fixed ? 'position:fixed;left:40px' : ''}" onclick="document.title+=1">Pay</button>
        </div>
        <script>
          pay.onpointerenter=()=>{ panel.style.paddingLeft='180px' };
          addEventListener("pointerdown", event=>{
            const left = pay.getBoundingClientRect().left;
            document.title += event.isTrusted && event.target === pay && left === ${fixed ? 40 : 220} ? "right" : "early";
          }, true);
        </script>`);
      await call("agent_browser_open", { url });
      const result = await call("agent_browser_click", { selector: '"Pay"' });
      expect(result.isError, textOf(result)).not.toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Logright1"');
    }
  }, 30_000);

  run("follows a sliding button and ignores its decorative tooltip", async () => {
    const url = fx.page("/moving", `<title>Log</title><button style="transition:transform .1s" id="pay" onclick="document.title+=1">Pay</button>
      <script>pay.onmouseenter=()=>{
        pay.style.transform='translateX(150px)';
        pay.insertAdjacentHTML("beforeend",'<span role="tooltip">Pay by card</span>');
      }</script>`);
    for (const selector of ['role=button[name="Pay"]', '"Pay"', "#pay"]) {
      await fixture.resetMouse();
      await call("agent_browser_open", { url });
      const result = await call("agent_browser_click", { selector });
      expect(result.isError, textOf(result)).not.toBe(true);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"Log1"');
    }
  }, 60_000);

  run("reports a confirmation immediately and leaves it for a person to answer", async () => {
    const url = fx.page("/confirm", `<title>Log</title><button id="ask" onclick="document.title += confirm('Proceed?') ? 'Y' : 'N'">Review</button>`);
    await call("agent_browser_open", { url });
    const click = await call("agent_browser_click", { selector: "#ask" });
    const dismiss = await relayCommand(fixture.spec, fixture.session, { action: "dialog", response: "dismiss" }, 2_000);
    expect(dismiss.success).toBe(true);
    expect(click.isError, textOf(click)).not.toBe(true);
    expect(textOf(click)).toMatch(/"dialogOpened":\s*true/u);
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogN"');
  }, 60_000);

  run("preserves a visible first match and refuses a hidden first match", async () => {
    const shown = '<button class="save" onpointerdown="document.title+=1">Save</button>';
    const hidden = '<button class="save" hidden onpointerdown="document.title+=2">Save</button>';
    for (const first of [false, true]) {
      await call("agent_browser_open", { url: fx.page("/hidden", "<title>Log</title>" + (first ? hidden + shown : shown + hidden)) });
      const answer = await call("agent_browser_click", { selector: ".save" });
      expect(!!answer.isError, textOf(answer)).toBe(first);
      expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe(first ? '"Log"' : '"Log1"');
    }
  }, 60_000);

  run("direct actions understand the same text and CSS selectors as scripts", async () => {
    const url = fx.page("/selectors", `<title>Log</title><button hidden>Open</button>
      <button id="open" onclick="document.title+='A'"><span>Open</span></button>
      <button onclick="document.title+='B'">It's "ready"</button>`);
    await call("agent_browser_open", { url });
    for (const selector of ['text="Open"', 'button:has-text("open")', "css=#open", `text=It's "ready"`]) {
      const clicked = await call("agent_browser_click", { selector });
      expect(clicked.isError, textOf(clicked)).not.toBe(true);
    }
    expect(textOf(await call("agent_browser_eval", { script: "document.title" }))).toBe('"LogAAAB"');
  }, 60_000);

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
    const { runtime, session } = fixture;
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
