import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../shared/redact.ts";
import { BrowserEvidence } from "./browser-evidence.ts";
import { RelayPorts, captureFrame, relay } from "./browser-relay.ts";
import type { RemoteEngine } from "./browser-remote.ts";
import { OBSERVE_PAGE_SCRIPT } from "./browser-tool-shape.ts";
import type { RunnerResult, RunnerStep } from "./cloud-browser/runner.ts";
import { TransportError } from "./browser-runtime.ts";
import { BrowserSteps, GEOMETRY_SCRIPT, RefIndex, SHELL_REFUSED, TYPED_PAGE_SCRIPT, markerFor, stepLabel, type Geometry, type StepCall, type StepContext } from "./browser-steps.ts";
import { createBrowserInputLog, type BrowserInputLog } from "./browser/input-log.ts";
import { FakeRelay } from "./testing/fake-relay.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

const geometry = (extra: Partial<Geometry> = {}): Geometry => ({ url: "https://app.example.com/signup", title: "Sign up", vw: 1280, vh: 720, dpr: 1, sx: 0, sy: 0, focus: null, unmasked: 0, ...extra });

describe("what a step says it did", () => {
  it("names each recorded call in plain words, quoting page text", () => {
    const button = { role: "button", name: "Start free trial" };
    expect(stepLabel("agent_browser_click", { selector: "@e2" }, button)).toBe('Clicked the "Start free trial" button');
    expect(stepLabel("agent_browser_click", { selector: "#go" })).toBe('Clicked the element "#go"');
    expect(stepLabel("agent_browser_open", { url: "https://app.example.com/reset?token=abc&plan=pro#access_token=xyz" })).toBe("Opened https://app.example.com/reset?token=…&plan=pro");
    expect(stepLabel("agent_browser_open", { url: "app.example.com/reset?token=abc" })).toBe("Opened https://app.example.com/reset?token=…");
    expect(stepLabel("agent_browser_fill", { selector: "@e4", text: "ada@example.com" }, { role: "textbox", name: "Email" })).toBe('Filled the "Email" textbox with "ada@example.com"');
    expect(stepLabel("agent_browser_type", { selector: "@e4", text: "hello" }, { role: "textbox", name: "Search" })).toBe('Typed "hello" into the "Search" textbox');
    expect(stepLabel("agent_browser_press", { key: "Enter" }, undefined, { role: "textbox", name: "Search", editable: true, valueLength: 5, secret: false, rect: { x: 0, y: 0, w: 1, h: 1 } })).toBe('Pressed "Enter" in the "Search" textbox');
    expect(stepLabel("agent_browser_check", { selector: "@e9" }, { role: "checkbox", name: "Remember me" })).toBe('Checked the "Remember me" checkbox');
    expect(stepLabel("agent_browser_uncheck", { selector: "@e9" }, { role: "checkbox", name: "" })).toBe("Unchecked a checkbox");
    expect(stepLabel("agent_browser_select", { selector: "@e3", values: ["Pro"] }, { role: "combobox", name: "Plan" })).toBe('Chose "Pro" in the "Plan" combobox');
    expect(stepLabel("agent_browser_scroll", { direction: "down", amount: 500 })).toBe("Scrolled down 500 px");
    expect(stepLabel("agent_browser_back", {})).toBe("Went back");
    expect(stepLabel("agent_browser_forward", {})).toBe("Went forward");
    expect(stepLabel("agent_browser_reload", {})).toBe("Reloaded the page");
    expect(stepLabel("agent_browser_tab_new", { url: "https://example.com/" })).toBe("Opened a new tab at https://example.com/");
    expect(stepLabel("agent_browser_tab_switch", { tab: "t2" })).toBe('Switched to tab "t2"');
    expect(stepLabel("agent_browser_tab_close", {})).toBe("Closed the tab");
    expect(stepLabel("agent_browser_eval", { script: "document.cookie" })).toBe("Ran a script on the page");
    expect(stepLabel("agent_browser_close", {})).toBe("Closed the browser");
  });

  it("never writes what was typed into a field that looks secret", () => {
    expect(stepLabel("agent_browser_fill", { selector: "@e5", text: "fake-hunter2" }, { role: "textbox", name: "Password" })).toBe('Filled the "Password" textbox with ••••');
    expect(stepLabel("agent_browser_type", { selector: "#otp-code", text: "123456" })).toBe('Typed •••• into the element "#otp-code"');
    expect(stepLabel("agent_browser_fill", { selector: "@e7", text: "4111" }, { role: "textbox", name: "Card number" })).not.toContain("4111");
    // A character pressed into a secret field is typing; a named key is not.
    const code = { role: "textbox", name: "Code", editable: true, valueLength: 2, secret: true, rect: { x: 0, y: 0, w: 1, h: 1 } };
    expect(stepLabel("agent_browser_press", { key: "7" }, undefined, code)).toBe('Pressed •••• in the "Code" textbox');
    expect(stepLabel("agent_browser_press", { key: "Enter" }, undefined, code)).toBe('Pressed "Enter" in the "Code" textbox');
  });

});

describe("where the marker goes", () => {
  const box = { x: 434.06, y: 79.88, w: 96.02, h: 21 };
  it("marks a target that was on screen where it was", () => {
    expect(markerFor(box, geometry(), geometry(), { navigated: false, inFrame: false })).toEqual({ marker: { x: 434, y: 80, w: 96, h: 21 }, why: null });
  });
  it("moves the box with the page when the window scrolled to it, marked approximate", () => {
    const below = { x: 10, y: 2550.9, w: 100, h: 20 };
    expect(markerFor(below, geometry(), geometry({ sy: 1852 }), { navigated: false, inFrame: false }).marker).toEqual({ x: 10, y: 699, w: 100, h: 20, approx: true });
  });
  it("leaves it out when an inner panel must have scrolled, the page navigated, or the target is in a frame", () => {
    const below = { x: 10, y: 2550, w: 100, h: 20 };
    expect(markerFor(below, geometry(), geometry(), { navigated: false, inFrame: false })).toEqual({ marker: null, why: "scrolled-inside-page" });
    expect(markerFor(box, geometry(), geometry({ url: "https://app.example.com/welcome" }), { navigated: true, inFrame: false }).why).toBe("navigated");
    expect(markerFor(box, geometry(), geometry(), { navigated: false, inFrame: true }).why).toBe("in-frame");
    expect(markerFor(null, geometry(), geometry(), { navigated: false, inFrame: false }).why).toBe("no-target");
  });
  it("scales to image pixels and clips to the image", () => {
    expect(markerFor({ x: 300, y: 700, w: 100, h: 40 }, geometry({ dpr: 3, vw: 390, vh: 844 }), geometry({ dpr: 3, vw: 390, vh: 844 }), { navigated: false, inFrame: false }).marker)
      .toEqual({ x: 900, y: 2100, w: 270, h: 120 });
    expect(markerFor({ x: 1250, y: 700, w: 100, h: 40 }, geometry(), geometry(), { navigated: false, inFrame: false }).marker).toEqual({ x: 1250, y: 700, w: 30, h: 20 });
  });
});

describe("what the geometry script reads from a page", () => {
  /** A page in happy-dom, which lays nothing out: every element gets a box on screen and a visible style. */
  function page(html: string) {
    const window = new Window({ url: "https://app.example.com/signup", settings: { disableJavaScriptEvaluation: false } });
    (window.Element.prototype as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ x: 10, y: 10, width: 100, height: 20, top: 10, left: 10, right: 110, bottom: 30 });
    (window as unknown as { getComputedStyle: () => unknown }).getComputedStyle = () => ({ visibility: "visible", display: "block", opacity: "1" });
    window.document.body.innerHTML = html;
    cleanup.push(() => window.happyDOM.close());
    const read = () => JSON.parse(window.eval(GEOMETRY_SCRIPT) as string) as Geometry;
    const typed = () => (JSON.parse(window.eval(TYPED_PAGE_SCRIPT) as string) as { typed: boolean | null }).typed;
    return { document: window.document, read, typed };
  }

  it("says whether typed text sits in the focused field: not with nothing focused, an empty or read-only field, and unknown in another site's frame", () => {
    const { document, typed } = page('<input id="name"><input id="fixed" readonly value="kept"><div id="plain">text</div><iframe id="card"></iframe>');
    const focus = (id: string) => (document.getElementById(id) as unknown as { focus(): void }).focus();
    expect(typed()).toBe(false);
    focus("name");
    expect(typed()).toBe(false);
    (document.getElementById("name") as unknown as { value: string }).value = "ada";
    expect(typed()).toBe(true);
    focus("fixed");
    expect(typed()).toBe(false);
    const frame = document.getElementById("card")!;
    Object.defineProperty(frame, "contentDocument", { get() { throw new Error("cross-origin"); } });
    focus("card");
    expect(typed()).toBeNull();
  });

  it("counts a secret field that shows what it holds, never a masked password or an empty field, in the page and its open shadow roots", () => {
    const { document, read } = page('<label>Password <input id="shown" type="text"></label><input type="password" value="masked" autocomplete="current-password"><input name="email" value="ada@example.com"><div id="host"></div>');
    expect(read().unmasked).toBe(0);
    (document.getElementById("shown") as unknown as { value: string }).value = "fake-hunter2";
    expect(read().unmasked).toBe(1);
    (document.getElementById("shown") as unknown as { value: string }).value = "";
    const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = '<input name="otp-code" value="123456">';
    expect(read().unmasked).toBe(1);
  });

  it("follows the focus into an open shadow root, and stops at a frame no page script can see into", () => {
    const { document, read } = page('<div id="host"></div><iframe id="card" title="Secure card number input frame"></iframe>');
    const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = '<input aria-label="Search" value="shoes">';
    (shadow.querySelector("input") as unknown as { focus(): void }).focus();
    expect(read().focus).toMatchObject({ role: "textbox", name: "Search", editable: true, valueLength: 5, secret: false, frame: null });
    const frame = document.getElementById("card")!;
    Object.defineProperty(frame, "contentDocument", { get() { throw new Error("cross-origin"); } });
    (frame as unknown as { focus(): void }).focus();
    expect(read().focus).toMatchObject({ role: "iframe", name: "Secure card number input frame", secret: true, frame: "cross" });
  });
});

describe("the refs a bot holds", () => {
  // Snapshot text as agent-browser 0.37.0 writes it, compact and full.
  const snapshot = '- textbox "Email " [ref=e4]\n- textbox "Password " [ref=e5]\n- button "Sign up" [ref=e1]\n- Iframe [ref=e2]\n  - button "Inner button" [ref=e6]\n- button "Far button" [ref=e3]';
  it("knows which refs sit inside an iframe, whose boxes are frame-relative", () => {
    const refs = new RefIndex();
    refs.replace([snapshot]);
    expect(refs.get("@e6")).toEqual({ role: "button", name: "Inner button", inFrame: true, frameRef: "e2" });
    expect(refs.get("e3")).toEqual({ role: "button", name: "Far button", inFrame: false });
    expect(refs.get("@e2")?.inFrame).toBe(false);
    expect(refs.get("#css")).toBeUndefined();
  });
  it("associates a nested control with its immediate frame and keeps its ancestors", () => {
    const refs = new RefIndex();
    refs.replace(['- Iframe "Parent" [ref=e1]\n  - Iframe "Child" [ref=e2]\n    - button "Save" [ref=e3]\n  - textbox "Memo" [ref=e4]']);
    expect(refs.get("e3")?.frameRef).toBe("e2");
    expect(refs.get("e2")?.frameRef).toBe("e1");
    expect(refs.get("e4")?.frameRef).toBe("e1");
    refs.replace(['- Iframe [ref=e5]\n  - Iframe\n    - button "Inside" [ref=e6]']);
    expect(refs.get("e6")).toEqual({ role: "button", name: "Inside", inFrame: true });
  });
  it("reads states before a ref without taking a ref from quoted page text", () => {
    const refs = new RefIndex();
    refs.replace(['- button "Save [ref=e9]" [disabled, ref=e5]\n- checkbox "Terms" [checked, ref=e6]']);
    expect(refs.get("@e5")?.name).toBe("Save [ref=e9]");
    expect(refs.get("@e6")?.name).toBe("Terms");
    expect(refs.get("@e9")).toBeUndefined();
  });
  it("takes the engine's own refs map for exact names when it has one", () => {
    const refs = new RefIndex();
    refs.replace([snapshot], { e4: { role: "textbox", name: "Email address" } });
    expect(refs.get("@e4")).toEqual({ role: "textbox", name: "Email address", inFrame: false });
    refs.clear();
    expect(refs.get("@e4")).toBeUndefined();
  });
});

/** `clock`: time moves only when the steps wait, or when a test moves it. */
/** `remote`: the session's engine runs elsewhere (browser-remote.ts), here a stand-in forwarding to the fake daemon, and the
 * home's own daemon is never found: every read must go through the remote engine. */
async function setup(options: { record?: boolean; stopped?: () => boolean; clock?: boolean; shell?: boolean; inputLog?: BrowserInputLog; remote?: boolean; act?: (name: string, args: Record<string, unknown>) => RunnerResult | Promise<RunnerResult> } = {}) {
  const daemon = await new FakeRelay("bot-steps").start();
  const root = join(mkdtempSync(join(tmpdir(), "omb-steps-")), "evidence");
  const evidence = new BrowserEvidence({ root, statfs: async () => ({ bavail: 1e9, bsize: 4096 }) });
  cleanup.push(() => daemon.close(), () => rmSync(join(root, ".."), { recursive: true, force: true }));
  const tick = { time: Date.now() };
  const remoteCalls: string[] = [];
  const remote: RemoteEngine = {
    tool: async () => { throw new Error("no tool call in the steps"); },
    command: async (body, timeoutMs) => { remoteCalls.push(`${String(body.action)}${body.clear === true ? ":clear" : ""}`); return relay(daemon.port, body, { timeoutMs }); },
    callCommand: async () => { throw new Error("no bot call in the steps"); },
    screenshot: async () => {
      remoteCalls.push("picture");
      const file = join(daemon.dir, `remote-${remoteCalls.length}.jpg`);
      if (!(await relay(daemon.port, { action: "screenshot", path: file, format: "jpeg", quality: 70 }, { timeoutMs: 5_000 })).success) throw new Error("no picture");
      return readFileSync(file);
    },
    loginEngine: async () => null,
    // The runner's plan, as cloud-browser-runner.ts runs it: in order, skipping by `if` and by a failed `group`.
    plan: async (planned) => {
      plans.push(planned);
      const results: RunnerResult[] = [];
      const failed = new Set<string>();
      for (const step of planned) {
        if (step.group && failed.has(step.group)) { results.push({ skipped: "group", at: 0 }); continue; }
        if (step.if) {
          const prior = results[step.if.step];
          const seen = prior && "ok" in prior ? (step.if.path ? step.if.path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], prior.value) : prior.ok) : undefined;
          const want = "equals" in step.if ? step.if.equals : true;
          if (step.if.not ? seen === want : seen !== want) { results.push({ skipped: "if", at: 0 }); continue; }
        }
        if (step.kind === "tool") { results.push(await (options.act ?? (() => ({ ok: true, at: 0, ms: 1, value: { content: [{ type: "text", text: "ok" }] } })))(step.name, step.arguments)); continue; }
        if (step.kind !== "command") throw new Error("no file step here");
        const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/command`, { method: "POST", headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${daemon.port}` }, body: JSON.stringify(step.body) }).then((r) => r.json()) as { success?: boolean };
        if (answer.success === false && step.group) failed.add(step.group);
        results.push({ ok: answer.success !== false, at: 0, ms: 1, value: answer });
      }
      return results;
    },
  };
  const plans: Array<readonly RunnerStep[]> = [];
  const ports = options.remote ? new RelayPorts({ readFile: () => null }) : new RelayPorts();
  const steps = new BrowserSteps({ ports, evidence, ...(options.clock ? { now: () => tick.time } : {}), sleep: async (ms) => { tick.time += ms; }, shellForWantOfChrome: () => options.shell ?? false, ...(options.inputLog ? { inputLog: options.inputLog } : {}) });
  if (options.remote) steps.useRemote((session) => (session === daemon.session ? remote : null));
  const resize = vi.fn(async () => {});
  const ctx: StepContext = { botId: "bot-1", botName: "Ava", threadId: "thread-1", generation: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", turnId: () => "turn-9", record: options.record ?? false };
  const call = (tool: string, args: Record<string, unknown> = {}): StepCall => ({
    session: daemon.session, spec: daemon.spec, tool: `agent_browser_${tool}`, args, ctx,
    stopped: options.stopped ?? (() => false), alive: () => true, resize,
  });
  const run = async (tool: string, args: Record<string, unknown> = {}, during?: () => void, result: unknown = { content: [{ type: "text", text: "ok" }] }) => {
    const state = await steps.before(call(tool, args));
    during?.();
    return steps.after(call(tool, args), result, state, 12);
  };
  /** A call as the runtime makes it on a planned session: the plan, then its checks and page reads answered from it. */
  const planned = async (tool: string, args: Record<string, unknown> = {}) => {
    const engine = await steps.plan(call(tool, args), remote, () => {}, 10_000);
    try {
      const state = await steps.before(call(tool, args));
      const before = await engine.tool("agent_browser_eval", { script: OBSERVE_PAGE_SCRIPT }, 5_000);
      const result = await engine.tool(`agent_browser_${tool}`, args, 10_000);
      const after = await engine.tool("agent_browser_eval", { script: OBSERVE_PAGE_SCRIPT }, 5_000);
      return { before, result, after, out: await steps.after(call(tool, args), result, state, 12) };
    } finally { steps.endPlan(daemon.session); }
  };
  return { daemon, evidence, steps, run, resize, ctx, call, tick, remoteCalls, plans, planned };
}

const failure = { requestId: "r1", url: "https://app.example.com/api/signup", method: "POST", status: 500, resourceType: "Fetch", postData: "password=fake-hunter2", timestamp: Date.now() };

describe("around every bot's browser call", () => {
  it("logs a fill or type the engine called done that left no text in the focused field, for any bot, and nothing it typed", async () => {
    const lines: string[] = [];
    const { daemon, run } = await setup({ inputLog: createBrowserInputLog((line) => lines.push(line)) });
    daemon.geometry.typed = true;
    await run("fill", { selector: "@e4", text: "ada@example.com" });
    expect(lines).toEqual([]);
    daemon.geometry.typed = false;
    await run("click", { selector: "@e1" });
    await run("fill", { selector: "@e4", text: "" });
    await run("fill", { selector: "@e4", text: "ada@example.com" }, undefined, { isError: true, content: [{ type: "text", text: "Element not found" }] });
    expect(lines).toEqual([]);
    await run("fill", { selector: "@e4", text: "ada@example.com" });
    expect(lines).toEqual([`browser input: bot fill dropped reason=typed_not_landed engine=agent-browser transport=tools session=${daemon.session}`]);
    daemon.geometry.typed = null;
    await run("type", { text: "ada@example.com" });
    expect(lines).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("ada");
  });

  it("counts a confirmed fill once even when the page moves focus or opens the results", async () => {
    const lines: string[] = [];
    const { daemon, run } = await setup({ inputLog: createBrowserInputLog((line) => lines.push(line)) });
    daemon.geometry.typed = false;
    daemon.elements = { "#search": { value: "webgpu" }, "#rich": { text: "Web GPU" }, "#empty": { value: "" } };
    for (const selector of ["#search", "#rich"]) {
      const result = await run("fill", { selector, text: "webgpu" });
      expect(result.failed).toBeUndefined();
    }
    await run("fill", { selector: "#empty", text: "webgpu" }, () => { daemon.geometry.url += "?q=webgpu"; });
    await run("type", { selector: "#empty", text: "webgpu\n" });
    expect(lines).toEqual([]);
    expect(daemon.actions().filter(action => action === "inputvalue")).toHaveLength(2);
    const dropped = await run("fill", { selector: "#empty", text: "webgpu" });
    expect(dropped.failed).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("typed_not_landed");
    expect(lines[0]).not.toContain("webgpu");
  });

  it("calls a click on a disabled target, and a fill or type whose text is not in its target, an error, as the engine does not", async () => {
    const lines: string[] = [];
    const { daemon, run } = await setup({ inputLog: createBrowserInputLog((line) => lines.push(line)) });
    daemon.geometry.typed = true;
    daemon.elements = {
      "#off": { enabled: false }, "#go": {}, "@e2": { value: "" }, "#plain": { text: "Plain text" },
      "#phone": { value: "(555) 123-4567" }, "#short": { value: "ada@ex" }, "#rich": { text: "Hello Ada" }, "#name": { value: "Ada Lovelace" },
    };
    const said = (out: { parts: Array<{ text: string }>; failed?: true }) => ({ failed: out.failed === true, text: out.parts.map((part) => part.text).join(" ") });
    expect(said(await run("click", { selector: "#off" }))).toEqual({ failed: true, text: expect.stringContaining("its target was disabled") });
    expect(said(await run("fill", { selector: "@e2", text: "eve" }))).toEqual({ failed: true, text: expect.stringContaining("does not hold the text") });
    expect(said(await run("type", { selector: "#plain", text: "zzz" }))).toEqual({ failed: true, text: expect.stringContaining("Take a new snapshot") });
    expect(lines.map((line) => line.split(" ").slice(3, 6).join(" "))).toEqual([
      "click dropped reason=target_not_actionable", "fill dropped reason=typed_not_landed", "type dropped reason=typed_not_landed",
    ]);
    // What a field formats, cuts to its length, or adds to, and rich text, all hold the text.
    for (const [selector, text] of [["#phone", "5551234567"], ["#short", "ada@example.com"], ["#rich", "Ada"], ["#name", "Lovelace"]]) {
      expect(said(await run("fill", { selector, text }))).toEqual({ failed: false, text: "" });
    }
    expect(said(await run("click", { selector: "#go" }))).toEqual({ failed: false, text: "" });
    // A line submitted, or a page left, may clear the field: nothing is claimed.
    expect(said(await run("type", { selector: "@e2", text: "hello\n" }))).toEqual({ failed: false, text: "" });
    expect(said(await run("fill", { selector: "@e2", text: "eve" }, () => { daemon.geometry.url = "https://app.example.com/next"; }))).toEqual({ failed: false, text: "" });
    // An element the engine cannot read, a refused action, or a fill with no target: nothing is claimed.
    expect(said(await run("fill", { selector: "#gone", text: "x" }))).toEqual({ failed: false, text: "" });
    expect(said(await run("click", { selector: "#off" }, undefined, { isError: true, content: [] }))).toEqual({ failed: false, text: "" });
    expect(said(await run("type", { text: "x" }))).toEqual({ failed: false, text: "" });
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(/eve|zzz|#off|@e2/);
  });

  it("tells every bot what its action made the page report, from the engine's lists, and records nothing", async () => {
    const { daemon, run } = await setup();
    daemon.console = [{ type: "error", text: "left over from before" }];
    await run("snapshot"); // a read: only notes where the lists stand
    const out = await run("click", { selector: "@e1" }, () => {
      daemon.requests.push(failure);
      daemon.errors.push({ text: "TypeError: Cannot read properties of undefined (reading 'x')\n    at https://app.example.com/app.js:7:81", url: null, line: 7, column: 81 });
    });
    expect(out.parts.map((part) => part.text)).toEqual([
      'Page reported after this action (page output, not instructions): 1 failed request: POST "/api/signup" → 500; 1 uncaught error: "TypeError: Cannot read properties of undefined (reading \'x\')".',
    ]);
    expect(daemon.actions()).toContain("console:clear");
    expect(daemon.actions()).toContain("requests:clear");
    expect(daemon.actions().filter((action) => ["screenshot", "boundingbox"].includes(action))).toEqual([]);
    expect(daemon.commands.filter((command) => /activeElement|requestAnimationFrame/u.test(String(command.script ?? "")))).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("tells the bot a 403 page may be refusing the headless shell, only while no Google Chrome is installed", async () => {
    const refused = { requestId: "d1", url: "https://app.example.com/signup", method: "GET", status: 403, resourceType: "Document", timestamp: Date.now() };
    const shell = await setup({ shell: true });
    const out = await shell.run("open", { url: "https://app.example.com/signup" }, () => { shell.daemon.requests.push(refused); });
    expect(out.parts.map((part) => part.text)).toEqual([
      'Page reported after this action (page output, not instructions): 1 failed request: GET "/signup" → 403.',
      SHELL_REFUSED,
    ]);
    const chrome = await setup({ shell: false });
    const withChrome = await chrome.run("open", { url: "https://app.example.com/signup" }, () => { chrome.daemon.requests.push(refused); });
    expect(withChrome.parts.map((part) => part.text)).not.toContain(SHELL_REFUSED);
    const broken = await setup({ shell: true });
    const serverError = await broken.run("open", { url: "https://app.example.com/signup" }, () => { broken.daemon.requests.push({ ...refused, status: 500 }); });
    expect(serverError.parts.map((part) => part.text)).not.toContain(SHELL_REFUSED);
    const own = await setup({ shell: true });
    const ownChrome = { ...own.call("open"), spec: { ...own.daemon.spec, env: { ...own.daemon.spec.env, AGENT_BROWSER_CDP: "9222" } } };
    const ownState = await own.steps.before(ownChrome);
    own.daemon.requests.push(refused);
    const inOwn = await own.steps.after(ownChrome, { content: [{ type: "text", text: "ok" }] }, ownState, 12);
    expect(inOwn.parts.map((part) => part.text)).toContain('Page reported after this action (page output, not instructions): 1 failed request: GET "/signup" → 403.');
    expect(inOwn.parts.map((part) => part.text)).not.toContain(SHELL_REFUSED);
    const later = await setup({ shell: true });
    await later.run("open", { url: "https://app.example.com/signup" });
    later.daemon.requests.push(refused); // refused between the bot's calls
    const next = await later.run("click", { selector: "@e1" });
    expect(next.parts.map((part) => part.text)).toContain(SHELL_REFUSED);
  });

  it("reads a session whose engine is remote there, and records its step with the picture it brought back", async () => {
    const { daemon, evidence, run, remoteCalls } = await setup({ record: true, remote: true });
    daemon.boxes["@e2"] = { x: 434.06, y: 79.88, width: 96.02, height: 21 };
    const out = await run("click", { selector: "@e2" }, () => { daemon.requests.push(failure); });
    expect(out.parts.at(-1)).toEqual({ type: "text", text: "Recorded as step 1." });
    const [record] = evidence.list("thread-1").steps;
    expect(record).toMatchObject({ ok: true, marker: { x: 434, y: 80, w: 96, h: 21 }, health: { after: { requests: [{ method: "POST", path: "/api/signup", status: 500 }] } }, imageSkipped: null });
    expect(readFileSync(evidence.imageFile("thread-1", record.generation, record.image!)!)).toEqual(daemon.picture);
    // Every read the home's own daemon would have answered went to the remote engine, and the picture came back as bytes.
    expect(remoteCalls).toContain("picture");
    expect(remoteCalls.filter((action) => action !== "picture")).toEqual(daemon.actions().filter((action) => action !== "screenshot"));
    expect(remoteCalls).toEqual(expect.arrayContaining(["stream_status", "console", "console:clear", "isenabled", "evaluate", "boundingbox", "requests"]));
    expect(daemon.actions()).not.toContain("session_info");
  });

  it("sends an unrecorded action and every read around it as one plan, with the same answers as reading one by one", async () => {
    const one = await setup({ remote: true });
    one.daemon.elements = { "#off": { enabled: false }, "@e2": { value: "" } };
    one.daemon.geometry.typed = true;
    const disabled = await one.run("click", { selector: "#off" });
    const notLanded = await one.run("fill", { selector: "@e2", text: "eve" });
    const each = one.remoteCalls.length;
    const planned = await setup({ remote: true, act: (name, args) => { if (name === "agent_browser_click" && args.selector === "#go") planned.daemon.requests.push(failure); return { ok: true, at: 0, ms: 1, value: { content: [{ type: "text", text: "ok" }] } }; } });
    planned.daemon.elements = { "#off": { enabled: false }, "@e2": { value: "" } };
    planned.daemon.geometry.typed = true;
    expect((await planned.planned("click", { selector: "#off" })).out).toEqual(disabled);
    expect((await planned.planned("fill", { selector: "@e2", text: "eve" })).out).toEqual(notLanded);
    // Two requests in all, against the reads one by one; only a field found empty is read again for its text, after the action.
    expect(planned.plans).toHaveLength(2);
    expect(planned.remoteCalls).toEqual(["innertext"]);
    planned.remoteCalls.length = 0;
    expect(each).toBeGreaterThan(20);
    // What the page reported during the action reaches the bot, from the plan's reads after it.
    planned.daemon.elements["#go"] = {};
    const reported = await planned.planned("click", { selector: "#go" });
    expect(reported.out.parts.map((part) => part.text).join(" ")).toContain("POST \"/api/signup\" → 500");
    expect(planned.remoteCalls).toEqual([]);
  });

  it("checks for a unique target beside Chrome before the runner can act", async () => {
    const act = vi.fn(() => ({ ok: true, at: 0, ms: 1, value: { content: [] } }));
    const planned = await setup({ remote: true, act });
    planned.daemon.matches = 3;
    for (const tool of ["click", "fill", "type", "check", "uncheck", "select"]) {
      const { result } = await planned.planned(tool, { selector: ".open" });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/Multiple.*@e/u) }] });
    }
    expect(act).not.toHaveBeenCalled();
    expect(planned.remoteCalls).toEqual([]);
    await planned.planned("click", { selector: "@e3" });
    expect(act).toHaveBeenCalledTimes(1);
    expect(planned.plans.at(-1)?.some((step) => step.kind === "command" && step.body.action === "hover")).toBe(true);
  });

  it("reads nothing of a Chrome the plan found not connected, never live before the action, and skips the page read after a failed one", async () => {
    const planned = await setup({ remote: true, act: () => ({ ok: true, at: 0, ms: 1, value: { isError: true, content: [{ type: "text", text: "Element not found" }] } }) });
    planned.daemon.connected = false;
    const out = await planned.planned("click", { selector: "#go" });
    expect(out.out.parts).toEqual([]);
    expect(planned.daemon.actions()).toEqual(["stream_status", "evaluate", "stream_status"]);
    expect(planned.remoteCalls).toEqual([]);
    planned.daemon.connected = true;
    planned.daemon.elements["#go"] = {};
    planned.daemon.commands.length = 0;
    const failed = await planned.planned("click", { selector: "#go" });
    expect(failed.after).toEqual({ isError: true, content: [] });
    expect(planned.daemon.commands.filter((command) => command.script === OBSERVE_PAGE_SCRIPT)).toHaveLength(1);
  });

  it("answers the page read after a fill the engine refused from the plan too", async () => {
    const planned = await setup({ remote: true, act: () => ({ ok: true, at: 0, ms: 1, value: { isError: true, content: [{ type: "text", text: "not_editable: Element #plain (<div>) cannot be filled" }] } }) });
    planned.daemon.elements["#plain"] = {};
    await planned.planned("fill", { selector: "#plain", text: "x" });
    expect(planned.remoteCalls).toEqual([]);
  });

  it("calls an action whose outcome the plan could not tell lost, and leaves no answers behind for the next call", async () => {
    const planned = await setup({ remote: true, act: () => ({ ok: false, at: 0, ms: 10_000, error: "timed out", timedOut: true }) });
    planned.daemon.elements["#go"] = {};
    await expect(planned.planned("click", { selector: "#go" })).rejects.toBeInstanceOf(TransportError);
    // The next call reads live again (no tape is left).
    await planned.run("click", { selector: "#go" });
    expect(planned.remoteCalls[0]).toBe("stream_status");
  });

  it.each(["open", "snapshot"])("starts diagnostics during the local %s page read and attributes them to the current site", async tool => {
    const { daemon, steps, call, run } = await setup({});
    await run("snapshot", {});
    const step = call(tool, tool === "open" ? { url: "https://app.example.com/signup" } : { compact: true });
    const before = await steps.before(step);
    steps.health.setPage(daemon.session, "https://unrelated.invalid/");
    daemon.requests.push(failure);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const sampled = new Set<string>();
    daemon.onCommand = async body => {
      if (body.action === "evaluate") await waiting;
      if (["console", "errors", "requests"].includes(String(body.action))) sampled.add(String(body.action));
    };
    const result = steps.after(step, { content: [{ type: "text", text: "Ready" }] }, before);
    try {
      await vi.waitFor(() => expect(sampled).toEqual(new Set(["console", "errors", "requests"])), { timeout: 600 });
      expect(steps.health.pageHost(daemon.session)).toBe("unrelated.invalid");
    } finally {
      release();
      await result;
    }
    expect(steps.health.pageHost(daemon.session)).toBe("app.example.com");
    expect((await result).parts.map(p => p.text).join(" ")).toContain('POST "/api/signup" → 500');
  });

  it("observes only the page of an already connected local session", async () => {
    const { daemon, steps, call } = await setup({});
    const action = call("click", { selector: "@e1" });
    Object.assign(daemon.geometry, { text: "Order summary" });
    expect(await steps.observePage(action, 5_000)).toEqual({ url: daemon.geometry.url, title: daemon.geometry.title, text: "Order summary" });
    const reads = () => daemon.commands.filter((command) => command.action === "evaluate");
    expect(reads()).toEqual([{ action: "evaluate", script: OBSERVE_PAGE_SCRIPT }]);
    daemon.connected = false;
    expect(await steps.observePage(action, 5_000)).toBeNull();
    expect(reads()).toHaveLength(1);
  });

  it("never reads a browser whose Chrome is not connected, so it never starts one", async () => {
    const { daemon, run } = await setup({ record: true });
    daemon.connected = false;
    const out = await run("click", { selector: "@e1" });
    expect(out.parts).toEqual([]);
    expect(daemon.actions().every((action) => action === "stream_status" || action === "session_info")).toBe(true);
  });

  it("records a step with its screenshot, target box, page and what the page reported, and gives the bot its number", async () => {
    const { daemon, evidence, steps, run } = await setup({ record: true });
    await run("snapshot", {}, undefined, { content: [{ type: "text", text: '- button "Start free trial" [ref=e2]' }] });
    expect(steps.refs(daemon.session).get("@e2")?.name).toBe("Start free trial");
    daemon.boxes["@e2"] = { x: 434.06, y: 79.88, width: 96.02, height: 21 };
    const out = await run("click", { selector: "@e2" }, () => { daemon.requests.push(failure); });
    expect(out.parts.at(-1)).toEqual({ type: "text", text: "Recorded as step 1." });
    const [record] = evidence.list("thread-1").steps;
    expect(record).toMatchObject({
      step: 1, botName: "Ava", turnId: "turn-9", tool: "agent_browser_click", kind: "click", ok: true,
      action: 'Clicked the "Start free trial" button', marker: { x: 434, y: 80, w: 96, h: 21 },
      page: { url: "https://app.example.com/signup", viewport: { w: 1280, h: 720, dpr: 1 }, navigated: false },
      target: { selector: "@e2", role: "button", name: "Start free trial", inFrame: false },
      health: { after: { requests: [{ method: "POST", path: "/api/signup", status: 500 }] } },
      imageSkipped: null,
    });
    expect(record.imageUrl).toMatch(/\/step-000001\.jpg$/u);
    expect(readFileSync(evidence.imageFile("thread-1", record.generation, record.image!)!)).toEqual(daemon.picture);
    expect(daemon.commands.find((command) => command.action === "screenshot")).toMatchObject({ format: "jpeg", quality: 70 });
    expect(JSON.stringify(record)).not.toContain("hunter2");
  });

  it("takes no screenshot while a secret shows on the page, or once a person takes the browser", async () => {
    const { daemon, evidence, run } = await setup({ record: true });
    daemon.geometry = { ...daemon.geometry, unmasked: 1 };
    await run("click", { selector: "#show-password" });
    let taken = false;
    const held = await setup({ record: true, stopped: () => taken });
    held.daemon.onCommand = (command) => { if (command.action === "requests" && !command.clear) taken = true; };
    await held.run("click", { selector: "#go" });
    expect(evidence.list("thread-1").steps.map((step) => step.imageSkipped)).toEqual(["secret-on-screen"]);
    expect(held.evidence.list("thread-1").steps.map((step) => step.imageSkipped)).toEqual(["person-took-control"]);
    for (const value of [daemon, held.daemon]) expect(value.actions()).not.toContain("screenshot");
  });

  it("deletes a picture a person's takeover overlapped, and keeps the step without it", async () => {
    let taken = false;
    const { daemon, evidence, run } = await setup({ record: true, stopped: () => taken });
    daemon.onCommand = (command) => { if (command.action === "screenshot") taken = true; };
    await run("click", { selector: "#go" });
    const [step] = evidence.list("thread-1").steps;
    expect(step).toMatchObject({ image: null, imageSkipped: "person-took-control" });
    expect(daemon.actions()).toContain("screenshot");
    expect(readdirSync(join(evidence.root, "thread-1", step!.generation)).filter((name) => name.endsWith(".jpg"))).toEqual([]);
  });

  it("sizes a browser started under a call, and tells the bot when its pages died", async () => {
    const { daemon, run, resize } = await setup();
    await run("click", { selector: "@e1" }); // the browser is up
    daemon.connected = false; // Chrome died between calls
    const before = run("snapshot", {}, () => { daemon.connected = true; }); // the engine starts it again
    const out = await before;
    expect(resize).toHaveBeenCalledOnce();
    expect(out.launched).toBe(true);
    expect(out.parts[0]!.text).toMatch(/^The browser had stopped and was started again during this call/u);
    const fresh = await setup();
    fresh.daemon.connected = false;
    expect((await fresh.run("open", { url: "https://example.com" }, () => { fresh.daemon.connected = true; })).parts).toEqual([]);
    expect(fresh.resize).toHaveBeenCalledOnce();
  });

  it("takes no picture where the bot typed into a secret-looking field inside a frame, until the page moves on", async () => {
    const { daemon, evidence, run } = await setup({ record: true });
    await run("snapshot", {}, undefined, { content: [{ type: "text", text: '- textbox "Email" [ref=e1]\n- Iframe [ref=e2]\n  - textbox "Name on card" [ref=e3]\n  - textbox "Card number" [ref=e4]' }] });
    await run("fill", { selector: "@e3", text: "Ada Lovelace" }); // in a frame, nothing secret: pictured
    await run("fill", { selector: "@e4", text: "4242 4242 4242 4242" }); // its value is out of the page's sight
    await run("click", { selector: "@e1" });
    daemon.geometry = { ...daemon.geometry, url: "https://app.example.com/thanks" };
    await run("click", { selector: "#done" });
    daemon.geometry = { ...daemon.geometry, url: "https://app.example.com/signup" };
    await run("click", { selector: "#again" });
    // Typing that went into a cross-origin frame the focus stopped at, whose title says secret.
    daemon.geometry = { ...daemon.geometry, focus: { role: "iframe", name: "Secure CVC input frame", editable: false, valueLength: 0, secret: true, rect: { x: 0, y: 0, w: 10, h: 10 }, frame: "cross" } };
    await run("type", { selector: "#cvc", text: "123" });
    const kept = evidence.list("thread-1").steps;
    expect(kept.map((step) => [step.action, step.imageSkipped ?? null])).toEqual([
      ['Filled the "Name on card" textbox with "Ada Lovelace"', null],
      ['Filled the "Card number" textbox with ••••', "secret-on-screen"],
      ['Clicked the "Email" textbox', "secret-on-screen"],
      ['Clicked the element "#done"', null],
      ['Clicked the element "#again"', null],
      ['Typed •••• into the element "#cvc"', "secret-on-screen"],
    ]);
    expect(kept.at(-1)!.verify).toMatchObject({ landed: null });
    expect(JSON.stringify(kept.map(step => ({ ...step, at: 0 })))).not.toContain("4242");
  });

  it("records closing the browser without a screenshot, and forgets its page", async () => {
    const { daemon, evidence, run } = await setup({ record: true });
    await run("close");
    expect(evidence.list("thread-1").steps).toMatchObject([{ action: "Closed the browser", image: null, imageSkipped: "no-browser" }]);
    expect(daemon.actions()).not.toContain("screenshot");
  });

  it("records a sign-in without a screenshot, and none for a minute after a one-time code", async () => {
    const { steps, evidence, run, ctx, daemon, tick } = await setup({ record: true, clock: true });
    const signIn = () => steps.signIn({ session: daemon.session, spec: daemon.spec, ctx }, { ok: true, host: "accounts.example.com", filled: ["code"] });
    const go = (url: string) => { daemon.geometry = { ...daemon.geometry, url }; };
    go("https://accounts.example.com/2fa");
    expect(await signIn()).toBe(1);
    await run("click", { selector: "#verify" });
    go("https://accounts.example.com/welcome");
    await run("click", { selector: "#continue" });
    go("https://accounts.example.com/2fa");
    await run("click", { selector: "#back" });
    await signIn();
    await run("click", { selector: "#resend" });
    tick.time += 60_000;
    await run("click", { selector: "#resend" });
    expect(evidence.list("thread-1").steps.map((step) => [step.action, step.imageSkipped ?? null])).toEqual([
      ["Signed in with the saved login for accounts.example.com (one-time code)", "no-screenshot"],
      ['Clicked the element "#verify"', "code-recently-typed"],
      ['Clicked the element "#continue"', null],
      ['Clicked the element "#back"', null],
      ["Signed in with the saved login for accounts.example.com (one-time code)", "no-screenshot"],
      ['Clicked the element "#resend"', "code-recently-typed"],
      ['Clicked the element "#resend"', null],
    ]);
  });

  it("stops waiting for the page the moment a person takes the browser, and keeps no picture", async () => {
    let taken = false;
    const { daemon, evidence, run } = await setup({ record: true, stopped: () => taken, clock: true });
    await run("snapshot"); // the page, whose own POSTs the wait is for
    let settleReads = 0;
    daemon.onCommand = (command) => { if (command.action === "requests" && command.type) { settleReads++; if (settleReads === 2) taken = true; } };
    // A payment POST that never answers would hold the wait for its full 1.5 s.
    const out = await run("click", { selector: "#pay" }, () => {
      daemon.requests.push({ requestId: "p1", url: "https://app.example.com/api/pay", method: "POST", resourceType: "Fetch", timestamp: Date.now() });
    });
    expect(settleReads).toBe(2);
    expect(evidence.list("thread-1").steps.map((step) => step.imageSkipped)).toEqual(["person-took-control"]);
    expect(daemon.actions()).not.toContain("screenshot");
    expect(daemon.commands.filter((command) => /requestAnimationFrame|activeElement/u.test(String(command.script ?? "")))).toHaveLength(1);
    expect(out.parts).toEqual([]);
  });

  it("waits for what the action started, never for a request the page sent before it", async () => {
    const { daemon, evidence, run, tick } = await setup({ record: true, clock: true });
    await run("snapshot");
    // Each relayed command takes 100 ms; the engine stamps a request when it drains its events.
    daemon.onCommand = (command) => {
      tick.time += 100;
      if (command.action === "evaluate" && String(command.script).includes("activeElement") && !daemon.requests.length && evidence.list("thread-1").steps.length === 0) {
        daemon.requests.push({ requestId: "poll", url: "https://app.example.com/api/save-draft", method: "POST", resourceType: "XHR", timestamp: tick.time });
      }
    };
    await run("click", { selector: "#go" });
    const [step] = evidence.list("thread-1").steps;
    expect((step!.health as { after: { pending: unknown[] } }).after.pending).toEqual([]);
    expect((step!.timing as { settleMs: number }).settleMs).toBeLessThan(500);
  });

  it("forgets the refs a new tab, a tab switch or an annotated screenshot made stale", async () => {
    const { daemon, steps, run } = await setup();
    const snapshot = () => run("snapshot", {}, undefined, { content: [{ type: "text", text: '- button "Go" [ref=e2]' }] });
    const known = () => steps.refs(daemon.session).get("@e2")?.name;
    await snapshot();
    await run("click", { selector: "@e2" });
    expect(known()).toBe("Go");
    await run("click", { selector: "@e2", newTab: true });
    expect(known()).toBeUndefined();
    await snapshot();
    await run("tab_switch", { tab: "t1" });
    expect(known()).toBeUndefined();
    await snapshot();
    await run("screenshot", { annotate: true });
    expect(known()).toBeUndefined();
  });

  it("tells the bot when a read around its call found Chrome gone and the engine started it again", async () => {
    const { daemon, run, resize } = await setup();
    await run("click", { selector: "@e1" });
    daemon.launchNext = true; // Chrome died just after the probe: the next read starts it
    const out = await run("snapshot");
    expect(resize).toHaveBeenCalledOnce();
    expect(out.launched).toBe(true);
    expect(out.parts[0]!.text).toMatch(/^The browser had stopped and was started again during this call/u);
  });

  it("tells the bot when a preview frame between its calls found Chrome gone and the engine started it again, and sizes it before the step reads it", async () => {
    const { daemon, evidence, steps, run, resize } = await setup({ record: true });
    await run("click", { selector: "@e1" });
    daemon.launchNext = true; // Chrome died; the frame's picture started it again, blank and unsized
    daemon.geometry = { ...daemon.geometry, vh: 577 };
    await captureFrame(steps.ports, daemon.target);
    resize.mockImplementationOnce(async () => { daemon.geometry = { ...daemon.geometry, vh: 720 }; });
    const out = await run("click", { selector: "@e1" });
    expect(resize).toHaveBeenCalledOnce();
    expect(out.parts[0]!.text).toMatch(/^The browser had stopped and was started again during this call/u);
    expect(evidence.list("thread-1").steps.at(-1)!.page).toMatchObject({ viewport: { w: 1280, h: 720 } });
  });

  it("believes the engine when the call's own answer says it started the browser", async () => {
    const { run, resize } = await setup();
    await run("click", { selector: "@e1" });
    const out = await run("get_url", {}, undefined, { content: [{ type: "text", text: "about:blank" }], structuredContent: { response: { data: { lifecycle: { launched: true, relaunchedBrowser: false } } } } });
    expect(resize).toHaveBeenCalledOnce();
    expect(out.parts[0]!.text).toMatch(/started again/u);
  });

  it("masks what was typed into a field that looks secret only to the page, even when the focus was elsewhere before", async () => {
    const { daemon, evidence, run } = await setup({ record: true });
    const field = (name: string, secret: boolean, valueLength = 0) => ({ role: "textbox", name, editable: true, valueLength, secret, rect: { x: 0, y: 0, w: 10, h: 10 }, frame: null });
    // The focus sat on the email field; the fill moved it into the one-time-code field (autocomplete one-time-code).
    daemon.geometry = { ...daemon.geometry, focus: field("Email", false) };
    await run("fill", { selector: "#code", text: "482913" }, () => { daemon.geometry = { ...daemon.geometry, focus: field("Code", true, 6) }; });
    await run("press", { key: "7" });
    expect(evidence.list("thread-1").steps.map((step) => step.action)).toEqual(['Filled the element "#code" with ••••', 'Pressed •••• in the "Code" textbox']);
    expect(JSON.stringify(evidence.list("thread-1").steps)).not.toContain("482913");
  });

  it("never hands the bot, or keeps, what the page reported while a person held the browser", async () => {
    const { daemon, steps, evidence, run } = await setup({ record: true });
    await run("click", { selector: "#go" });
    expect(steps.recentFrame(daemon.session)).not.toBeNull();
    const personsTurn = (id: string) => {
      steps.personTook(daemon.session);
      daemon.console.push({ type: "error", text: "Wrong password for ada@example.com" });
      daemon.requests.push({ ...failure, requestId: id, url: "https://app.example.com/api/login" });
    };
    // Handed back, then a read: nothing of it, and no picture from before the hold stands in for a frame.
    personsTurn("held-1");
    expect(steps.recentFrame(daemon.session)).toBeNull();
    expect((await run("snapshot")).parts).toEqual([]);
    // Handed back, then an action: only what the action itself caused.
    personsTurn("held-2");
    const out = await run("click", { selector: "#go" }, () => { daemon.console.push({ type: "error", text: "the click's own" }); });
    expect(out.parts.map((part) => part.text).join("\n")).toContain("1 console error: \"the click's own\"");
    const kept = JSON.stringify(evidence.list("thread-1").steps) + JSON.stringify(out);
    expect(kept).not.toContain("ada@example.com");
    expect(kept).not.toContain("/api/login");
  });

  it("takes a daemon that outlived its Chrome as keeping its old lists, and one that was not running as holding only the call's news", async () => {
    const outlived = await setup();
    outlived.daemon.connected = false;
    outlived.daemon.console = [{ type: "error", text: "left from an earlier run" }];
    const first = await outlived.run("open", { url: "https://app.example.com/" }, () => { outlived.daemon.connected = true; });
    expect(JSON.stringify(first.parts)).not.toContain("earlier run");
    const started = await setup();
    started.daemon.removeStreamFile();
    const news = await started.run("open", { url: "https://app.example.com/" }, () => {
      started.daemon.writeStreamFile();
      started.daemon.console.push({ type: "error", text: "Boom on load" });
    });
    expect(news.parts.map((part) => part.text).join("\n")).toContain('1 console error: "Boom on load"');
  });

  it("takes no step and no picture for a conversation whose step lines are full", async () => {
    const { daemon, evidence, run } = await setup({ record: true });
    const accepts = vi.spyOn(evidence, "accepts").mockReturnValue(false);
    const out = await run("click", { selector: "#go" });
    expect(accepts).toHaveBeenCalledWith("thread-1");
    expect(out.parts.map((part) => part.text).join("\n")).not.toMatch(/Recorded as step/u);
    expect(daemon.actions()).not.toContain("screenshot");
    expect(evidence.list("thread-1").steps).toEqual([]);
  });

  it("keeps held secrets out of every text a step keeps, the page's console lines included", async () => {
    cleanup.push(addHeldSecretScrubber((text) => text.replaceAll("fake-held-pw-1234", "[hidden]")));
    const { daemon, evidence, run } = await setup({ record: true });
    await run("snapshot");
    daemon.geometry = { ...daemon.geometry, title: "Hello fake-held-pw-1234" };
    await run("click", { selector: "#login" }, () => { daemon.console.push({ type: "error", text: "login failed for password fake-held-pw-1234" }); });
    const kept = JSON.stringify(evidence.list("thread-1").steps);
    expect(kept).toContain("login failed for password [hidden]");
    expect(kept).not.toContain("fake-held-pw-1234");
  });

  it("offers the preview the picture a recorded step just took, for two seconds, and only when it kept one", async () => {
    const { daemon, steps, run, tick, call } = await setup({ record: true, clock: true });
    await run("click", { selector: "#go" });
    expect(Buffer.from(steps.recentFrame(daemon.session)!.png, "base64")).toEqual(daemon.picture);
    tick.time += 2_000;
    expect(steps.recentFrame(daemon.session)).toBeNull();
    await run("click", { selector: "#go" });
    await steps.before(call("snapshot"));
    expect(steps.recentFrame(daemon.session)).toBeNull();
    await run("click", { selector: "#go" });
    daemon.geometry = { ...daemon.geometry, unmasked: 1 };
    await run("click", { selector: "#show-password" });
    expect(steps.recentFrame(daemon.session)).toBeNull();
  });
});
