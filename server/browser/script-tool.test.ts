import { describe, expect, it } from "vitest";

import { BROWSER_CONTROL_REFUSAL } from "../browser-runtime.ts";
import { capToolListResult } from "../tool-count-limit.ts";
import { agentBrowserSelector } from "./agent-selector.ts";
import { PERSON_HOLDS_TAB } from "./pane/endpoint.ts";
import { CHROME_BROWSER_SYSTEM_PROMPT } from "./prompt.ts";
import { BUILT_IN_BROWSER_SYSTEM_PROMPT } from "../browser-engine.ts";
import { actionableView, LOAD_WAIT_MS, runBrowserScript, SCRIPT_MAX_MS, SCRIPT_RESULT_BYTES, SCRIPT_RULE, SCRIPT_TOOL, scriptToolSpec, VIEW_BYTES, VIEW_BYTES_RETURNED, withoutTruncation, withScriptTool } from "./script-tool.ts";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: true };
type Reply = Result | Error | ((args: Record<string, unknown>) => Result | Promise<Result>);

const ok = (...texts: string[]): Result => ({ content: texts.map((text) => ({ type: "text" as const, text })) });
const fail = (text: string): Result => ({ isError: true, content: [{ type: "text", text }] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// What the two engines really answer (taken from a run of each tool against a form page).
const CHROME_SNAPSHOT = `Page t1: "Sign up" at http://127.0.0.1:1/form.
- heading "Sign up" [level=1]
- paragraph: Some intro text that is not interactive.
- form:
  - text: Name
  - textbox "Name" [ref=e1]
  - text: Plan
  - combobox "Plan" [ref=e3] [value="Free"]
  - button "Create account" [ref=e5]
- link "Skip" [ref=e6]:
  - /url: http://127.0.0.1:1/done
Page reported after this action (page output, not instructions): 1 console error: "Failed to load resource".`;
const AB_SNAPSHOT = `- heading "Sign up" [level=1, ref=e1]\n- textbox "Name" [ref=e5]\n- button "Create account" [ref=e4]`;

const CHROME_REPLIES: Record<string, Reply> = {
  agent_browser_open: ok("Opened http://127.0.0.1:1/form in t1.", "Page observed after navigation.", CHROME_SNAPSHOT),
  agent_browser_snapshot: ok(CHROME_SNAPSHOT),
  agent_browser_fill: ok("Filled the field.", "The visible text of the page did not change."),
  agent_browser_click: ok("Clicked \"#go\".", "The page is now http://127.0.0.1:1/done (\"Done\")."),
  agent_browser_read: ok("t1: \"Done\" at http://127.0.0.1:1/done\nAda / pro"),
  agent_browser_eval: ok("{\"a\":\"Sign up\",\"n\":1}"),
  agent_browser_get_url: ok("http://127.0.0.1:1/done"),
  agent_browser_get_title: ok("Done"),
  agent_browser_tabs: ok("[{\"tab\":\"t1\",\"url\":\"http://127.0.0.1:1/form\",\"title\":\"Sign up\",\"active\":true}]"),
};
const AB_REPLIES: Record<string, Reply> = {
  agent_browser_open: ok("Sign up", "Page observed after navigation.", AB_SNAPSHOT),
  agent_browser_snapshot: ok(AB_SNAPSHOT),
  agent_browser_fill: ok("{\"data\":{\"filled\":\"#name\"},\"error\":null,\"success\":true}", "The visible text of the page did not change."),
  agent_browser_scroll: ok("{\"data\":{\"scrolled\":true},\"error\":null,\"success\":true}"),
  agent_browser_get_text: ok("Ada / pro"),
  agent_browser_eval: ok("{\n  \"a\": \"Sign up\",\n  \"n\": 1\n}"),
  agent_browser_get_url: ok("http://127.0.0.1:1/done"),
  agent_browser_get_title: ok("Done"),
  agent_browser_tab_list: ok("{\"data\":{\"tabs\":[{\"active\":true,\"tabId\":\"t1\",\"url\":\"about:blank\"}]},\"error\":null,\"success\":true}"),
};

/** Each engine ends an action's answer with what it did to the page (describePageChange). */
const ACTIONS = new Set(["agent_browser_click", "agent_browser_fill", "agent_browser_type", "agent_browser_press", "agent_browser_select", "agent_browser_check", "agent_browser_uncheck", "agent_browser_hover"]);
const STAYED = "The visible text of the page did not change.";

function engine(chrome: boolean, replies: Record<string, Reply> = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const known = { ...(chrome ? CHROME_REPLIES : AB_REPLIES), ...replies };
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    const plain = chrome ? "Done." : "{\"data\":{},\"error\":null,\"success\":true}";
    const reply = known[name] ?? (ACTIONS.has(name) ? ok(plain, STAYED) : ok(plain));
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(args) : reply;
  };
  const run = async (script: string, options: { timeoutMs?: number; graceMs?: number; view?: boolean } = {}) => {
    const result = await runBrowserScript({ name: SCRIPT_TOOL, arguments: { script, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), ...(options.view !== undefined ? { view: options.view } : {}) } }, { chrome, call, ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}) });
    return { result, text: result.content[0]!.text, calls };
  };
  return { run, calls };
}

const EVERY_FUNCTION = `
await page.open("https://example.com/form");
await page.click("e5");
await page.click("@e6");
await page.fill("#name", "Ada", { submit: true });
await page.type("text=Email", "a@b.c");
await page.press("Enter");
await page.select("#plan", "pro");
await page.select("e3", ["a", "b"]);
await page.check("#terms");
await page.check("#terms", false);
await page.hover("e2");
await page.scroll({ dy: 300 });
await page.scroll({ dx: -50, dy: -20, target: "#list" });
await page.wait({ text: "Welcome", target: "#spinner", gone: true, load: "load", ms: 20, timeoutMs: 2000 });
await page.text();
await page.text("e7");
await page.snapshot();
await page.eval("document.title");
await page.back(); await page.forward(); await page.reload();
await page.tabs(); await page.tab(2);
await page.url(); await page.title();
`;

describe("a script's page functions as each engine's tool calls", () => {
  it("names a ref as ref and anything else as selector on the Chrome engine", async () => {
    const { run, calls } = engine(true);
    const { result, text } = await run(EVERY_FUNCTION);
    expect(result.isError, text).toBeUndefined();
    expect(calls.slice(0, -1)).toEqual([
      ["agent_browser_open", { url: "https://example.com/form" }],
      // The click's answer names the page it moved to, so the step waits for that page to load before it returns.
      ["agent_browser_click", { ref: "e5" }],
      ["agent_browser_wait", { load: "load", timeoutMs: LOAD_WAIT_MS }],
      ["agent_browser_click", { ref: "e6" }],
      ["agent_browser_wait", { load: "load", timeoutMs: LOAD_WAIT_MS }],
      ["agent_browser_fill", { selector: "#name", text: "Ada", submit: true }],
      ["agent_browser_type", { selector: "text=Email", text: "a@b.c" }],
      ["agent_browser_press", { key: "Enter" }],
      ["agent_browser_select", { selector: "#plan", values: ["pro"] }],
      ["agent_browser_select", { ref: "e3", values: ["a", "b"] }],
      ["agent_browser_check", { selector: "#terms", checked: true }],
      ["agent_browser_check", { selector: "#terms", checked: false }],
      ["agent_browser_hover", { ref: "e2" }],
      ["agent_browser_scroll", { dy: 300 }],
      ["agent_browser_scroll", { selector: "#list", dx: -50, dy: -20 }],
      ["agent_browser_wait", { selector: "#spinner", ms: 20, text: "Welcome", gone: true, load: "load", timeoutMs: 2000 }],
      ["agent_browser_read", {}],
      ["agent_browser_read", { ref: "e7" }],
      ["agent_browser_snapshot", {}],
      ["agent_browser_eval", { expression: "document.title" }],
      ["agent_browser_navigate", { action: "back" }],
      ["agent_browser_navigate", { action: "forward" }],
      ["agent_browser_navigate", { action: "reload" }],
      ["agent_browser_tabs", { action: "list" }],
      ["agent_browser_tabs", { action: "switch", tab: "t2" }],
      ["agent_browser_get_url", {}],
      ["agent_browser_get_title", {}],
    ]);
    // The page as it is afterwards, read once more.
    expect(calls.at(-1)).toEqual(["agent_browser_snapshot", {}]);
  });

  it("names both as selector on agent-browser, a ref written @e12, and uses its own tools for each wait and move", async () => {
    const { run, calls } = engine(false);
    const { result, text } = await run(EVERY_FUNCTION);
    expect(result.isError, text).toBeUndefined();
    expect(calls.slice(0, -2)).toEqual([
      ["agent_browser_open", { url: "https://example.com/form" }],
      ["agent_browser_click", { selector: "@e5" }],
      ["agent_browser_click", { selector: "@e6" }],
      ["agent_browser_fill", { selector: "#name", text: "Ada" }],
      ["agent_browser_press", { key: "Enter" }],
      ["agent_browser_type", { selector: expect.stringMatching(/^xpath=\/\/body\/\/\*.*"email"/u), text: "a@b.c" }],
      ["agent_browser_press", { key: "Enter" }],
      ["agent_browser_select", { selector: "#plan", values: ["pro"] }],
      ["agent_browser_select", { selector: "@e3", values: ["a", "b"] }],
      ["agent_browser_check", { selector: "#terms" }],
      ["agent_browser_uncheck", { selector: "#terms" }],
      ["agent_browser_hover", { selector: "@e2" }],
      ["agent_browser_scroll", { direction: "down", amount: 300 }],
      ["agent_browser_scroll", { selector: "#list", direction: "up", amount: 20 }],
      ["agent_browser_scroll", { selector: "#list", direction: "left", amount: 50 }],
      ["agent_browser_wait_ms", { ms: 20 }],
      ["agent_browser_wait_for_load", { state: "load", waitTimeoutMs: 2000 }],
      ["agent_browser_wait_for_text", { text: "Welcome", waitTimeoutMs: 2000 }],
      ["agent_browser_wait_for_selector", { selector: "#spinner", state: "hidden", waitTimeoutMs: 2000 }],
      ["agent_browser_get_text", { selector: "body" }],
      ["agent_browser_get_text", { selector: "@e7" }],
      ["agent_browser_snapshot", { interactive: true, compact: true }],
      ["agent_browser_eval", { script: "document.title" }],
      // Its history moves do not say where they went, so each waits for the page to load.
      ["agent_browser_back", {}],
      ["agent_browser_wait_for_load", { state: "load", waitTimeoutMs: LOAD_WAIT_MS }],
      ["agent_browser_forward", {}],
      ["agent_browser_wait_for_load", { state: "load", waitTimeoutMs: LOAD_WAIT_MS }],
      ["agent_browser_reload", {}],
      ["agent_browser_wait_for_load", { state: "load", waitTimeoutMs: LOAD_WAIT_MS }],
      ["agent_browser_tab_list", {}],
      ["agent_browser_tab_switch", { tab: "2" }],
      ["agent_browser_get_url", {}],
      ["agent_browser_get_title", {}],
    ]);
    expect(calls.slice(-2)).toEqual([["agent_browser_snapshot", { interactive: true, compact: true }], ["agent_browser_get_url", {}]]);
  });

  it("waits for an address on agent-browser by reading it until it matches, and says where the page is when it never does", async () => {
    let reads = 0;
    const moving = engine(false, { agent_browser_get_url: () => ok(++reads < 3 ? "http://127.0.0.1:1/form" : "http://127.0.0.1:1/done?x=1") });
    const found = await moving.run(`await page.wait({ urlIncludes: "/done", timeoutMs: 3000 }); return "there";`);
    expect(found.text).toContain("Returned: there");
    expect(moving.calls.filter(([name]) => name === "agent_browser_get_url").length).toBeGreaterThanOrEqual(3);

    const stuck = await engine(false, { agent_browser_get_url: ok("http://127.0.0.1:1/form") }).run(`await page.wait({ urlIncludes: "/done", timeoutMs: 300 });`);
    expect(stuck.result.isError).toBe(true);
    expect(stuck.text).toContain("Step 1 (wait) failed: Waited 300ms without the address containing \"/done\"; it is http://127.0.0.1:1/form.");
  });

  it("gives the program each step's own words, and each read's value", async () => {
    const chrome = await engine(true).run(`
      const opened = await page.open("http://127.0.0.1:1/form");
      const filled = await page.fill("#name", "Ada");
      const clicked = await page.click("#go");
      return { opened, filled, clicked, text: await page.text("#who"), value: await page.eval("x"), url: await page.url(), title: await page.title(), tabs: await page.tabs(), tree: await page.snapshot() };`);
    expect(JSON.parse(chrome.text.split("\n")[0]!.replace("Returned: ", ""))).toEqual({
      opened: "Opened http://127.0.0.1:1/form in t1.",
      filled: "Filled the field.\nThe visible text of the page did not change.",
      clicked: "Clicked \"#go\".\nThe page is now http://127.0.0.1:1/done (\"Done\").",
      text: "Ada / pro", value: { a: "Sign up", n: 1 }, url: "http://127.0.0.1:1/done", title: "Done",
      tabs: [{ tab: "t1", url: "http://127.0.0.1:1/form", title: "Sign up", active: true }],
      tree: actionableView(CHROME_SNAPSHOT),
    });

    const agentBrowser = await engine(false).run(`
      return { filled: await page.fill("#name", "Ada"), scrolled: await page.scroll({ dy: 10 }), text: await page.text(), value: await page.eval("x"), tabs: await page.tabs(), tree: await page.snapshot() };`);
    expect(JSON.parse(agentBrowser.text.split("\n")[0]!.replace("Returned: ", ""))).toEqual({
      // agent-browser's {"success":true,…} envelope is left out when the step also said what changed, and is just its data otherwise.
      filled: "The visible text of the page did not change.", scrolled: "{\"scrolled\":true}", text: "Ada / pro", value: { a: "Sign up", n: 1 },
      tabs: [{ active: true, tabId: "t1", url: "about:blank" }], tree: AB_SNAPSHOT,
    });
  });
});

describe("a script's failures", () => {
  it("throws a failed step into the program, which may catch it and go on", async () => {
    const { run, calls } = engine(true, { agent_browser_click: (args) => (args.selector === "#missing" ? fail("No element matches #missing.") : ok("Clicked.", STAYED)) });
    const { result, text } = await run(`
      let caught = "";
      try { await page.click("#missing"); } catch (error) { caught = error.message; }
      await page.click("#there");
      return caught;`);
    expect(result.isError).toBeUndefined();
    expect(text).toContain("Returned: No element matches #missing.");
    expect(text).toContain("Steps: 2 ran in ");
    expect(text).toContain("failed and caught: 1 click");
    expect(calls.map(([name, args]) => `${name} ${String(args.selector ?? "")}`.trim())).toEqual(["agent_browser_click #missing", "agent_browser_click #there", "agent_browser_snapshot"]);
  });

  it("stops at an uncaught step failure and reports the line, the step's own text and the steps that ran; nothing is retried", async () => {
    const { run, calls } = engine(true, { agent_browser_click: fail("The element ref e9 is stale or belongs to another tab. Take a fresh snapshot and use its ref.") });
    const { result, text } = await run(`await page.open("http://127.0.0.1:1/form");\nawait page.fill("e1", "Ada");\nawait page.click("e9");\nawait page.fill("e1", "never");`);
    expect(result.isError).toBe(true);
    expect(text).toContain("The script stopped at line 3: Step 3 (click) failed: The element ref e9 is stale or belongs to another tab. Take a fresh snapshot and use its ref.");
    expect(text).toMatch(/Steps: 1 open \d+ms, 2 fill \d+ms, 3 click \d+ms \(failed\)\./u);
    expect(text).toContain("Page now:\nPage t1: \"Sign up\"");
    expect(calls.filter(([name]) => name === "agent_browser_click")).toHaveLength(1);
    expect(calls.filter(([name]) => name === "agent_browser_fill")).toHaveLength(1);
  });

  it("treats a step that throws as a failed step too", async () => {
    const { text, result } = await engine(false, { agent_browser_click: new Error("The browser is closing. Try again shortly.") }).run(`await page.click("#go");`);
    expect(result.isError).toBe(true);
    expect(text).toContain("The script stopped at line 1: Step 1 (click) failed: The browser is closing. Try again shortly.");
  });

  it("throws again, as it came, what a step threw because the turn or the bot's browser changed", async () => {
    const gone = Object.assign(new Error("Browser access changed while connecting."), { status: 409 });
    const { run, calls } = engine(true, { agent_browser_click: gone });
    await expect(run(`for (let i = 0; i < 3; i++) { try { await page.click("#go"); } catch {} }\nreturn "kept going";`)).rejects.toBe(gone);
    expect(calls).toHaveLength(1);
  });

  it("names a program's own mistakes with their line and lists the functions there are", async () => {
    const unknown = await engine(true).run(`await page.open("http://127.0.0.1:1/");\nawait page.doubleClick("e1");`);
    expect(unknown.result.isError).toBe(true);
    expect(unknown.text).toContain("The script stopped at line 2: TypeError: page.doubleClick is not a function.");
    expect(unknown.text).toContain("Functions: page.open(url) page.click(target)");
    const syntax = await engine(true).run(`let x = ;`);
    expect(syntax.text).toContain("The script stopped at line 1: SyntaxError");
    expect(syntax.text).toContain("Steps: none ran.");
    expect(syntax.calls).toEqual([]);
    const empty = await engine(true).run("  ");
    expect(empty.result.isError).toBe(true);
    expect(empty.text).toContain("needs a script");
  });
});

describe("a person taking the browser during a script", () => {
  it.each([
    ["thrown", new Error(BROWSER_CONTROL_REFUSAL)],
    ["answered", fail(BROWSER_CONTROL_REFUSAL)],
  ])("stops the script at the step that was refused (%s), whatever the program catches", async (_how, refusal) => {
    const { run, calls } = engine(true, { agent_browser_click: refusal });
    const { result, text } = await run(`
      await page.fill("#name", "Ada");
      try { await page.click("#go"); } catch {}
      try { await page.fill("#name", "again"); } catch {}
      return "done";`);
    expect(result.isError).toBe(true);
    expect(text).toContain("A person took control of the browser, so the script stopped.");
    expect(text).toMatch(/Steps: 1 fill \d+ms, 2 click \d+ms \(failed\)\./u);
    expect(calls.map(([name]) => name)).toEqual(["agent_browser_fill", "agent_browser_click", "agent_browser_snapshot"]);
  });

  it("stops the same way when the person holds the pane tab the step is for", async () => {
    const { text, result } = await engine(true, { agent_browser_click: fail(PERSON_HOLDS_TAB) }).run(`try { await page.click("#go"); } catch {}\nawait page.fill("#name", "Ada");`);
    expect(result.isError).toBe(true);
    expect(text).toContain("A person took control of the browser, so the script stopped.");
    expect(text).toMatch(/Steps: 1 click \d+ms \(failed\)\./u);
  });

  it("leaves the page view out when the browser refuses that read too", async () => {
    const { text } = await engine(false, { agent_browser_click: new Error(BROWSER_CONTROL_REFUSAL), agent_browser_snapshot: new Error(BROWSER_CONTROL_REFUSAL) }).run(`await page.click("#go");`);
    expect(text).toContain("A person took control of the browser");
    expect(text).not.toContain("Page now:");
  });
});

describe("a script's time", () => {
  it("refuses a step asked for after the deadline and says which steps ran", async () => {
    const { run, calls } = engine(true, { agent_browser_click: async () => { await sleep(450); return ok("Clicked."); } });
    const { result, text } = await run(`for (let i = 0; i < 10; i++) await page.click("#next");`, { timeoutMs: 1_000 });
    expect(result.isError).toBe(true);
    expect(text).toContain("The script ran out of time (1000ms) at line 1; steps after that did not run.");
    expect(text).toMatch(/Steps: 1 click \d+ms, 2 click \d+ms, 3 click \d+ms\./u);
    expect(calls.filter(([name]) => name === "agent_browser_click")).toHaveLength(3);
    expect(text).toContain("Page now:");
  });

  it("answers without a step still running a little after the deadline, and does not read the page behind it", async () => {
    const { run, calls } = engine(true, { agent_browser_click: () => new Promise<Result>(() => {}) });
    const started = Date.now();
    const { result, text } = await run(`await page.fill("#name", "Ada");\nawait page.click("#slow");`, { timeoutMs: 1_000, graceMs: 100 });
    // Well before the usual grace of 5 s would have ended.
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(result.isError).toBe(true);
    expect(text).toContain("The script ran out of time (1000ms) while step 2 (click) was still running. That step may still finish: look at the page before doing it again.");
    expect(text).toMatch(/Steps: 1 fill \d+ms, 2 click \d+ms \(still running\)\./u);
    expect(text).not.toContain("Page now:");
    expect(calls.map(([name]) => name)).toEqual(["agent_browser_fill", "agent_browser_click"]);
  });

  it("never lets the whole call pass the most a script may take: no grace is added past it", async () => {
    // A clock that reads 100 ms short of the limit from the script's second look at it on.
    let reads = 0;
    const began = Date.now();
    const result = await runBrowserScript({ arguments: { script: `await page.click("#slow");`, timeoutMs: SCRIPT_MAX_MS } }, {
      chrome: true, graceMs: 5_000, now: () => (reads++ === 0 ? 0 : SCRIPT_MAX_MS - 100), call: () => new Promise(() => {}),
    });
    expect(result.content[0]!.text).toContain("while step 1 (click) was still running");
    expect(Date.now() - began).toBeLessThan(2_000);
  });

  it("holds a wait and a sleep to the time the script has left", async () => {
    const { run, calls } = engine(true);
    const started = Date.now();
    await run(`await page.wait({ text: "x", timeoutMs: 60000 }); await page.wait(60000); await sleep(60000); return 1;`, { timeoutMs: 1_000 });
    expect(Date.now() - started).toBeLessThan(2_500);
    const [first, second] = calls.map(([, args]) => args);
    expect(first!.timeoutMs).toBeGreaterThan(0);
    expect(first!.timeoutMs).toBeLessThanOrEqual(1_000);
    expect(second!.ms).toBeLessThanOrEqual(1_000);
  });

  it("runs one step at a time in the order asked, and finishes a step the program did not wait for", async () => {
    let inFlight = 0;
    let most = 0;
    const slow = async () => { most = Math.max(most, ++inFlight); await sleep(30); inFlight--; return ok("Clicked.", STAYED); };
    const { run, calls } = engine(true, { agent_browser_click: slow, agent_browser_hover: slow });
    const { result, text } = await run(`await Promise.all([page.click("#a"), page.hover("#b"), page.click("#c")]);\npage.click("#d");\nreturn "left one running";`);
    expect(result.isError).toBeUndefined();
    expect(most).toBe(1);
    expect(calls.map(([name, args]) => `${name.replace("agent_browser_", "")} ${String(args.selector ?? "")}`.trim())).toEqual(["click #a", "hover #b", "click #c", "click #d", "snapshot"]);
    expect(text).toContain("Steps: 4 ran in ");
  });
});

describe("a script's answer", () => {
  it("is one text part: what it returned, what it logged, one line for the steps, and the page as it is now", async () => {
    const { result, text } = await engine(true).run(`console.log("first", { n: 1 });\nawait page.fill("#name", "Ada");\nconsole.log("second");\nreturn { ok: true };`);
    expect(result.content).toHaveLength(1);
    expect(result.isError).toBeUndefined();
    const lines = text.split("\n");
    expect(lines[0]).toBe("Returned: {\"ok\":true}");
    expect(lines.slice(1, 4)).toEqual(["Log:", "first {\"n\":1}", "second"]);
    expect(lines[4]).toMatch(/^Steps: 1 ran in \d+ms\.$/u);
    expect(lines.slice(5).join("\n")).toBe(`Page now:\n${actionableView(CHROME_SNAPSHOT)}`);
  });

  it("leads agent-browser's page view with the address, which its tree does not carry", async () => {
    const { text } = await engine(false).run(`const report = await page.click("#go");`);
    expect(text).toContain(`The script finished and returned nothing.`);
    expect(text).toContain(`Page now:\nPage at http://127.0.0.1:1/done\n${AB_SNAPSHOT}`);
  });

  it("does not read the page again when the script's last step was a snapshot, or when no step ran", async () => {
    const snapshotLast = await engine(true).run(`await page.click("#go");\nreturn await page.snapshot();`);
    expect(snapshotLast.text).not.toContain("Page now:");
    expect(snapshotLast.calls.filter(([name]) => name === "agent_browser_snapshot")).toHaveLength(1);
    // A returned tree too long to show whole is cut, so the page is read for the answer after all.
    const tree = Array.from({ length: 300 }, (_, index) => `- button "Item number ${index}" [ref=e${index + 1}]`).join("\n");
    const cut = await engine(true, { agent_browser_snapshot: ok(`Page t1: "Long" at http://127.0.0.1:1/long.\n${tree}`) }).run(`return await page.snapshot();`);
    expect(cut.text).toContain("more characters)");
    expect(cut.text).toContain("Page now:\nPage t1: \"Long\"");
    const nothing = await engine(true).run(`return 1 + 1;`);
    expect(nothing.text).toBe("Returned: 2\nSteps: none ran.");
    expect(nothing.calls).toEqual([]);
  });

  it("stays within its size: a long page view is cut by whole lines, to less when the script returned a value, then everything else", async () => {
    const tree = Array.from({ length: 2_000 }, (_, index) => `- button "Item number ${index}" [ref=e${index + 1}]`).join("\n");
    const long = engine(true, { agent_browser_snapshot: ok(`Page t1: "Long" at http://127.0.0.1:1/long.\n${tree}`) });
    const viewOf = (text: string) => text.slice(text.indexOf("Page now:\n") + "Page now:\n".length);
    const kept = await long.run(`await page.click("#go");\nreturn "kept";`);
    expect(kept.text).toContain("Returned: kept");
    expect(Buffer.byteLength(viewOf(kept.text))).toBeLessThanOrEqual(VIEW_BYTES_RETURNED);
    expect(Buffer.byteLength(viewOf(kept.text))).toBeGreaterThan(VIEW_BYTES_RETURNED - 200);
    expect(kept.text).toMatch(/\nPage now:\nPage t1: "Long"[^]*\n- button "Item number 0" \[ref=e1\][^]*\n… \(\d+ more lines; agent_browser_snapshot shows them\)$/u);
    // A program's last expression is what it returns, so this one ends with a statement.
    const nothing = await long.run(`const report = await page.click("#go");`);
    expect(Buffer.byteLength(viewOf(nothing.text))).toBeLessThanOrEqual(VIEW_BYTES);
    expect(Buffer.byteLength(viewOf(nothing.text))).toBeGreaterThan(VIEW_BYTES - 200);

    const loud = await engine(true).run(`for (let i = 0; i < 400; i++) console.log("line " + i + " " + "x".repeat(60));\nawait page.click("#go");\nreturn "y".repeat(50000);`);
    expect(Buffer.byteLength(loud.text)).toBeLessThanOrEqual(SCRIPT_RESULT_BYTES);
    expect(loud.text).toContain("Steps: 1 ran in ");
  });
});

describe("text selectors", () => {
  it("preserves pointer labels until the runtime selects a driver and keeps the agent-browser XPath translation", async () => {
    const { run, calls } = engine(false);
    const { result, text } = await run(`
      await page.click("text=Next");
      await page.click('text="Save it"');
      await page.click("a.pager:has-text('Next')");
      await page.fill(${JSON.stringify(`text=He said "it's"`)}, "x");
      await page.wait({ target: "text=Done", timeoutMs: 1000 });
      await page.click("css=#go");`, { view: false });
    expect(result.isError, text).toBeUndefined();
    const raw = calls.map(([, args]) => args.selector ?? args.text);
    expect(raw.slice(0, 3)).toEqual(["text=Next", 'text="Save it"', "a.pager:has-text('Next')"]);
    const selectors = raw.map(value => typeof value === "string" ? agentBrowserSelector(value) : value);
    const shown = `[not(ancestor-or-self::*[@hidden or @aria-hidden="true" or contains(translate(@style, " ", ""), "display:none")])]`;
    const lower = (needle: string) => `contains(translate(normalize-space(.), "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz"), ${needle})`;
    // The innermost shown element whose text holds it, in any case; quoted, exactly.
    expect(selectors[0]).toBe(`xpath=//body//*[not(self::script or self::style or self::noscript or self::template)][${lower(`"next"`)}][not(*[${lower(`"next"`)}])]${shown}`);
    expect(selectors[1]).toBe(`xpath=//body//*[not(self::script or self::style or self::noscript or self::template)][normalize-space(.)="Save it"][not(*[normalize-space(.)="Save it"])]${shown}`);
    expect(selectors[2]).toBe(`xpath=//body//a[contains(concat(" ", normalize-space(@class), " "), " pager ")][${lower(`"next"`)}]${shown}`);
    // Text with quotes of both kinds.
    expect(selectors[3]).toContain(`concat("he said ", '"', "it's", '"', "")`);
    // Its selector wait takes no XPath: a text target is waited for as text.
    expect(calls[4]).toEqual(["agent_browser_wait_for_text", { text: "Done", waitTimeoutMs: 1000 }]);
    expect(selectors[5]).toBe("#go");
  });

  it("refuses, without a call, a selector neither engine reads, and says what to write instead", async () => {
    const agentBrowser = engine(false);
    const ab = await agentBrowser.run(`
      const errors = [];
      for (const target of ["role=button[name=Save]", "#list >> text=Next", "button:text('Go')", "div > a:has-text('Next')"]) {
        try { await page.click(target); } catch (error) { errors.push(error.message); }
      }
      try { await page.wait({ target: "text=Loading", gone: true }); } catch (error) { errors.push(error.message); }
      return errors;`, { view: false });
    const abErrors = JSON.parse(ab.text.split("\n")[0]!.replace("Returned: ", "")) as string[];
    expect(abErrors.slice(0, 4)).toEqual(["role=button[name=Save]", "#list >> text=Next", "button:text('Go')", "div > a:has-text('Next')"].map((target) =>
      `The selector ${target} is not one this browser reads. Write a ref (e12), CSS, or text=Label for the element showing that text.`));
    expect(abErrors[4]).toContain("cannot wait for text=Loading to go");
    expect(agentBrowser.calls).toEqual([]);

    const chrome = engine(true);
    const { text } = await chrome.run(`await page.click("a:has-text('Next')");`);
    expect(text).toContain(`Step 1 (click) failed: The selector a:has-text('Next') is not one this browser reads. Write a ref (e12), CSS, text=Label for the element showing that text, or role=button[name="Label"].`);
    expect(chrome.calls.filter(([name]) => name === "agent_browser_click")).toEqual([]);
  });
});

describe("an action that opens a page", () => {
  const moved = ok("{\"data\":{\"clicked\":\"#go\"},\"error\":null,\"success\":true}", "The page is now http://127.0.0.1:1/done (\"Done\"). Refs from earlier snapshots do not apply to it; take a snapshot before acting on refs.");

  it("returns once that page has loaded, on either engine, and waits for nothing when the page stayed", async () => {
    const agentBrowser = engine(false, { agent_browser_click: (args) => (args.selector === "#go" ? moved : ok("{\"data\":{},\"error\":null,\"success\":true}", "The visible text of the page did not change.")) });
    const { result, text } = await agentBrowser.run(`const report = await page.click("#go");\nawait page.click("#stay");\nawait page.press("Enter");\nreturn report;`, { view: false });
    expect(result.isError, text).toBeUndefined();
    expect(agentBrowser.calls.map(([name, args]) => [name, args.selector ?? args.state ?? args.key])).toEqual([
      ["agent_browser_click", "#go"], ["agent_browser_wait_for_load", "load"], ["agent_browser_click", "#stay"], ["agent_browser_press", "Enter"],
    ]);
    // The step still answers with the action's own words, and counts as one step.
    expect(text).toContain("Returned: The page is now http://127.0.0.1:1/done");
    expect(text).toMatch(/Steps: 3 ran in \d+ms\./u);

    const chrome = engine(true);
    await chrome.run(`await page.click("#go");\nawait page.fill("#name", "Ada");\nawait page.back();`, { view: false });
    // Chrome's navigate already waits for the load.
    expect(chrome.calls.map(([name]) => name)).toEqual(["agent_browser_click", "agent_browser_wait", "agent_browser_fill", "agent_browser_navigate"]);
  });

  it("waits too when a click, fill or press could not say what it did to the page, as when its read raced a slow navigation", async () => {
    const silent = ok("{\"data\":{\"clicked\":\"#go\"},\"error\":null,\"success\":true}");
    const { calls, run } = engine(false, { agent_browser_click: silent, agent_browser_hover: ok("{\"data\":{},\"error\":null,\"success\":true}") });
    await run(`await page.click("#go");\nawait page.hover("#menu");`, { view: false });
    expect(calls.map(([name]) => name)).toEqual(["agent_browser_click", "agent_browser_wait_for_load", "agent_browser_hover"]);
  });

  it("holds the wait to the time the script has left, and says a page still loading instead of failing the action", async () => {
    const { run, calls } = engine(false, { agent_browser_click: moved, agent_browser_wait_for_load: fail("Wait timed out after 1000ms") });
    const { result, text } = await run(`return await page.click("#go");`, { timeoutMs: 1_000, view: false });
    expect(result.isError).toBeUndefined();
    expect((calls[1]![1].waitTimeoutMs as number)).toBeLessThanOrEqual(1_000);
    expect(text).toMatch(/^Returned: The page is now [^\n]*\nThe page was still loading after \d+ms\./u);
  });

  it("stops the script when a person takes the browser during that wait", async () => {
    const { run } = engine(false, { agent_browser_click: moved, agent_browser_wait_for_load: new Error(BROWSER_CONTROL_REFUSAL) });
    const { result, text } = await run(`try { await page.click("#go"); } catch {}\nawait page.fill("#name", "Ada");`, { view: false });
    expect(result.isError).toBe(true);
    expect(text).toContain("A person took control of the browser, so the script stopped.");
  });
});

describe("the page view's size and its banner", () => {
  const banner = "⚠️ TRUNCATED by OpenMausBot: kept the first 31,402 of 82,020 chars; the text is cut mid-way, so it may be incomplete JSON. The rest was NOT shown. If the tool supports paging (offset/limit/page) or a narrower query or filter, call it again for the remaining items; never assume you saw everything.";
  const hint = " For a snapshot, pass selector or depth, or set compact; for one value such as a price, use agent_browser_get_text with a selector instead of reading the whole page.";
  const cut = `${banner}\n\n- link "Jump to content" [ref=e302]\n- heading "Ada Lovelace" [level=1, ref=e309]\n- link "[58" \n\n${banner}${hint}`;

  it("drops the runtime's truncation banners, and the line it cut mid-way, and says the tree goes on", () => {
    expect(withoutTruncation(cut)).toBe(`- link "Jump to content" [ref=e302]\n- heading "Ada Lovelace" [level=1, ref=e309]\n… (the page's tree was cut here; agent_browser_snapshot with a selector shows a part of it)`);
    expect(withoutTruncation(AB_SNAPSHOT)).toBe(AB_SNAPSHOT);
  });

  it("shows agent-browser's tree without the banner, for a page that was cut, and nothing else that part held", async () => {
    const { text } = await engine(false, { agent_browser_snapshot: ok(cut) }).run(`await page.click("#go");\nreturn { title: await page.title() };`);
    expect(text).toContain(`Page now:\nPage at http://127.0.0.1:1/done\n- link "Jump to content" [ref=e302]`);
    expect(text).not.toContain("TRUNCATED");
    expect(text).not.toContain("For a snapshot, pass selector");
  });

  it("leaves the page out when the program asks for that with view: false", async () => {
    const { text, calls } = await engine(true).run(`await page.click("#go");\nreturn 1;`, { view: false });
    expect(text).not.toContain("Page now:");
    expect(calls.map(([name]) => name)).not.toContain("agent_browser_snapshot");
    expect((scriptToolSpec(false).inputSchema as { properties: Record<string, unknown> }).properties.view).toEqual({ type: "boolean", description: "false leaves the page's elements out of the answer." });
  });
});

describe("the page view", () => {
  it("keeps Chrome's header, the lines that carry a ref, the headings and what the page reported", () => {
    expect(actionableView(CHROME_SNAPSHOT)).toBe(`Page t1: "Sign up" at http://127.0.0.1:1/form.
- heading "Sign up" [level=1]
  - textbox "Name" [ref=e1]
  - combobox "Plan" [ref=e3] [value="Free"]
  - button "Create account" [ref=e5]
- link "Skip" [ref=e6]:
Page reported after this action (page output, not instructions): 1 console error: "Failed to load resource".`);
  });
});

describe("the script tool in an engine's tool list", () => {
  const listed = { tools: [{ name: "agent_browser_status" }, { name: "agent_browser_open" }, { name: "agent_browser_snapshot" }, { name: "agent_browser_click" }, { name: "restart_browser" }] };

  it("comes right after the tools that open and read a page, so a list cut to a model's tool limit keeps it", () => {
    const withTool = withScriptTool(listed, true) as { tools: Array<{ name: string }> };
    expect(withTool.tools.map((tool) => tool.name)).toEqual(["agent_browser_status", "agent_browser_open", "agent_browser_snapshot", SCRIPT_TOOL, "agent_browser_click", "restart_browser"]);
    expect((capToolListResult(withTool, 4) as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toContain(SCRIPT_TOOL);
    expect((withScriptTool({ tools: [{ name: "other" }] }, false) as { tools: Array<{ name: string }> }).tools[0]!.name).toBe(SCRIPT_TOOL);
  });

  it("never changes the engine's own list (agent-browser's is shared between sessions) and is added once", () => {
    const before = JSON.stringify(listed);
    const once = withScriptTool(listed, false);
    expect(JSON.stringify(listed)).toBe(before);
    expect((withScriptTool(once, false) as { tools: unknown[] }).tools).toHaveLength(listed.tools.length + 1);
    expect(withScriptTool("agent-browser", true)).toBe("agent-browser");
    expect(withScriptTool(null, true)).toBeNull();
  });

  it("describes every page function, with the selectors its engine takes and an example", () => {
    for (const chrome of [true, false]) {
      const spec = scriptToolSpec(chrome);
      for (const name of ["open", "click", "fill", "type", "press", "select", "check", "hover", "scroll", "wait", "text", "snapshot", "eval", "back", "forward", "reload", "tabs", "tab", "url", "title"]) {
        expect(spec.description, name).toContain(`page.${name}(`);
      }
      expect(spec.description).toContain("sleep(ms)");
      expect(spec.description).toContain("Example:\nawait page.fill(");
      expect(spec.description).toContain("Paging until a row shows up:\nfor (");
      expect(spec.description).toContain("text=Next");
      expect(spec.description.includes("role=button")).toBe(chrome);
      expect(spec.description).toContain("Actions wait for the page they open to load: never sleep after them.");
      expect(spec.description).toContain("page.text() alone is the whole page: give a target");
      expect(spec.description).toContain("view: false");
      expect((spec.inputSchema as { required: string[] }).required).toEqual(["script"]);
      // Paid for on every turn whether or not the tool is used, and cut by a session's tool budget: keep it short.
      expect(spec.description.length).toBeLessThanOrEqual(2_100);
      // The first sentence is what a list cut to its shortest still shows: the rule for when to write a script.
      expect(spec.description.split(/(?<=[.!?])\s/u)[0]).toBe(SCRIPT_RULE);
    }
    // Both browsers' prompts say the same rule.
    for (const prompt of [CHROME_BROWSER_SYSTEM_PROMPT, BUILT_IN_BROWSER_SYSTEM_PROMPT]) expect(prompt).toContain(SCRIPT_RULE.replace(/\.$/u, ""));
  });
});
