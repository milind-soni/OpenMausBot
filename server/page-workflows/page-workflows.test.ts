// Page workflows through the real sharing broker, to a pretend desktop that checks every argument as a lent screen does.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { lentScreenArguments } from "../../electron/lent-screen-tools.mjs";
import { SharedComputers } from "../shared-computers.ts";
import { createPageWorkflows, type PageRunCall, type PageWorkflowDeps } from "./index.ts";
import { matching, screenItems } from "./screen.ts";
import { parseWorkflow } from "./workflow.ts";

const secret = "a".repeat(64);
const brokers: SharedComputers[] = [];
afterEach(() => { for (const broker of brokers.splice(0)) broker.close(); });

const ADD = `
await computer.open("Adder");
await computer.click({ app: "Adder", role: "button", name: "Clear" });
for (const digit of String(args.n)) await computer.click({ app: "Adder", role: "button", name: digit });
await computer.check({ app: "Adder", role: "text", value: String(args.n) });
const [shown] = await computer.read({ app: "Adder", role: "text" });
return { shown: shown.value };`;

/** A pretend app with digit buttons, a Clear button and a display. */
function desktop(broker: SharedComputers, options: { name?: string; broken?: boolean; extra?: string; delayMs?: number; screen?: boolean } = {}) {
  const id = randomUUID();
  const owner = { session: `s-${id}`, person: "ada" };
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const state = { shown: "", snapshot: 0, open: false, stop: false };
  broker.register({ id, name: options.name ?? "Studio", environmentId: randomUUID(), folders: [], terminal: false, computer: options.screen ?? true }, owner, secret);
  const names = ["Clear", ..."0123456789"];
  const answer = (tool: string, args: Record<string, unknown>) => {
    if (tool === "launch_app") { state.open = true; return { pid: 7 }; }
    if (tool === "list_apps") return { apps: state.open ? [{ pid: 7, name: "Adder", running: true }] : [] };
    if (tool === "list_windows") return { windows: [{ window_id: 70, pid: 7, title: "Adder", layer: 0, z_index: 1, is_on_screen: true }] };
    if (tool === "get_window_state") {
      state.snapshot += 1;
      const rows = names.map((name, index) => `  - [${index + 1}] AXButton (${name}) [actions=[press]]`);
      return { snapshot_id: `s${state.snapshot}`, elements_complete: true, tree_markdown: [`- [0] AXWindow "Adder" [actions=[raise]]`, ...rows, `  - AXStaticText = "${state.shown}"`, ...(options.extra ? [options.extra] : [])].join("\n") };
    }
    if (tool === "click") {
      const [snapshot, index] = String(args.element_token).split(":");
      if (snapshot !== `s${state.snapshot}`) return null;
      const name = names[Number(index) - 1]!;
      state.shown = name === "Clear" ? "" : options.broken ? state.shown : state.shown + name;
      return {};
    }
    return null;
  };
  const loop = (async () => {
    while (!state.stop) {
      const job = await broker.poll(id, owner.session, secret).catch(() => "closed" as const);
      if (job === "closed" || state.stop) return;
      if (!job) continue;
      const tool = String(job.operation.tool_name);
      const checked = lentScreenArguments(tool, job.operation.arguments) as { arguments: Record<string, unknown>; error?: string };
      calls.push({ tool, args: job.operation.arguments ?? {} });
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const structured = checked.error ? null : answer(tool, checked.arguments);
      try {
        broker.liveJob(id, owner.session, secret, job.id);
        broker.complete(id, owner.session, secret, job.id, structured
          ? { content: [], structuredContent: structured } : { content: [{ type: "text", text: checked.error ?? "stale element" }], isError: true });
      } catch { /* the run gave up on it */ }
    }
  })();
  return { id, calls, state, loop };
}

async function until(done: () => boolean) {
  for (const deadline = Date.now() + 5_000; !done();) {
    if (Date.now() > deadline) throw new Error("it never happened");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function setup(source = ADD, header = "", deps: Partial<PageWorkflowDeps> = {}) {
  const broker = new SharedComputers(() => true);
  brokers.push(broker);
  const workflow = parseWorkflow(`${header}\n\`\`\`js\n${source}\n\`\`\``);
  const pages = createPageWorkflows({ workflow: (_bot, name) => (name === "add" ? workflow : null), computers: broker, refusal: () => null, by: () => null, ...deps });
  const run = (call: Partial<PageRunCall> = {}) => pages.run({ botId: "b", name: "add", args: { n: 12 }, engaged: true, person: "ada", ...call });
  return { broker, run };
}

describe("page workflows", () => {
  it("stops at the next action once the viewer may no longer run it, or the workflow changes", async () => {
    let allowed = true;
    const first = setup();
    const studio = desktop(first.broker, { delayMs: 20 });
    const stopped = first.run({ allowed: () => allowed });
    await until(() => studio.calls.some((call) => call.tool === "click"));
    allowed = false;
    expect(await stopped).toMatchObject({ ok: false, message: expect.stringContaining("no longer run") });

    let source = ADD;
    const second = setup(ADD, "", { workflow: () => parseWorkflow(`\`\`\`js\n${source}\n\`\`\``) });
    const other = desktop(second.broker, { delayMs: 20 });
    const changed = second.run();
    await until(() => other.calls.some((call) => call.tool === "click"));
    source = "return 1;";
    expect(await changed).toMatchObject({ ok: false, message: expect.stringContaining("changed or switched off") });
  });

  it("runs a program on the person's lent computer and says what it checked", async () => {
    const { broker, run } = setup();
    const app = desktop(broker);
    expect(await run()).toEqual({ ok: true, result: { shown: "12" }, checked: true });
    expect(app.calls.filter((one) => one.tool === "click")).toHaveLength(3);
    app.state.stop = true;
  });

  it("queues clicks made together, one whole run after another", async () => {
    const { broker, run } = setup();
    const app = desktop(broker);
    expect(await Promise.all([12, 34, 56].map((n) => run({ args: { n } })))).toEqual(["12", "34", "56"].map((shown) => ({ ok: true, result: { shown }, checked: true })));
    app.state.stop = true;
  });

  it("keeps a bot off the screen while a workflow runs, and lets it back after", async () => {
    const { broker, run } = setup();
    const app = desktop(broker, { delayMs: 10 });
    const running = run();
    await expect.poll(() => app.calls.length).toBeGreaterThan(0);
    const look = () => broker.request({ computer_id: app.id, action: "computer_call", tool_name: "list_apps", arguments: {} }, "ada", () => true);
    await expect(look()).rejects.toThrow("busy");
    expect(await running).toMatchObject({ ok: true });
    await expect(look()).resolves.toBeTruthy();
    app.state.stop = true;
  });

  it("fails plainly when the app did not do it, and says to look first", async () => {
    const { broker, run } = setup(ADD.replace("value: String(args.n) }", "value: String(args.n), timeoutMs: 300 }"));
    const app = desktop(broker, { broken: true });
    const answer = await run();
    expect(answer).toMatchObject({ ok: false, status: 422 });
    expect(answer).toMatchObject({ message: expect.stringContaining('expected text holding "12" in Adder') });
    expect(answer).toMatchObject({ message: expect.stringContaining("look at Studio before trying again") });
    app.state.stop = true;
  });

  it("names a button that isn't there or isn't the only one", async () => {
    const missing = setup('await computer.open("Adder"); await computer.click({ app: "Adder", role: "button", name: "Launch" });');
    const app = desktop(missing.broker);
    expect(await missing.run()).toMatchObject({ ok: false, message: expect.stringContaining('There is no button "Launch" in Adder') });
    const twice = setup();
    const other = desktop(twice.broker, { extra: "  - [12] AXButton (Clear)" });
    expect(await twice.run()).toMatchObject({ ok: false, message: expect.stringContaining("There are 2 matches") });
    app.state.stop = other.state.stop = true;
  }, 15_000);

  it("refuses without a click, a person, a workflow, or a computer it may use", async () => {
    const { broker, run } = setup();
    expect(await run({ engaged: false })).toMatchObject({ status: 403 });
    expect(await run({ person: null })).toMatchObject({ status: 403 });
    expect(await run({ name: "other" })).toMatchObject({ status: 404 });
    expect(await run()).toMatchObject({ status: 409, message: expect.stringContaining("None of your computers") });
    const app = desktop(broker);
    expect(await run({ person: "bob" })).toMatchObject({ status: 409 });
    const second = desktop(broker, { name: "Laptop" });
    expect(await run()).toMatchObject({ status: 409, message: expect.stringContaining("which one") });
    expect([...app.calls, ...second.calls]).toEqual([]);
    app.state.stop = second.state.stop = true;
  });

  it("uses the computer the workflow names, and never runs one that has to ask first", async () => {
    const named = setup(ADD, "computer: laptop");
    const studio = desktop(named.broker), laptop = desktop(named.broker, { name: "Laptop" });
    expect(await named.run()).toMatchObject({ ok: true });
    expect(studio.calls).toEqual([]);
    const asks = setup(ADD, "confirm: Send it?");
    const app = desktop(asks.broker);
    expect(await asks.run()).toMatchObject({ status: 409, message: expect.stringContaining("Send it?") });
    expect(app.calls).toEqual([]);
    studio.state.stop = laptop.state.stop = app.state.stop = true;
  });

  it("stops at the next action once the bot may no longer use the screen", async () => {
    let off = false;
    const { broker, run } = setup(ADD, "", { refusal: () => (off ? "Works on is Off." : null) });
    const app = desktop(broker, { delayMs: 10 });
    const running = run();
    await expect.poll(() => app.calls.length).toBeGreaterThan(1);
    off = true;
    expect(await running).toMatchObject({ ok: false, message: expect.stringContaining("Works on is Off (line") });
    app.state.stop = true;
  });

  it("stops a program that never ends", async () => {
    const { broker, run } = setup("while (true) {}", "", { runMs: 200 });
    const app = desktop(broker);
    expect(await run()).toMatchObject({ ok: false, message: expect.stringContaining("ran past") });
    app.state.stop = true;
  });
});

describe("reading a window", () => {
  it("reads titles, descriptions, values and what is switched off", () => {
    const items = screenItems('- [0] AXWindow "Pad"\n  - [1] AXTextField "Name" = "Ada" [id=x]\n  - [2] AXButton (Save) [enabled=false actions=[press]]\n  - AXStaticText = "Saved"', "s1")!;
    expect(items).toEqual([
      { role: "AXWindow", name: "Pad", value: "", token: "s1:0" }, { role: "AXTextField", name: "Name", value: "Ada", token: "s1:1" },
      { role: "AXButton", name: "Save", value: "", token: "s1:2", disabled: true }, { role: "AXStaticText", name: "", value: "Saved" },
    ]);
    expect(matching(items, { text: "save" }).map((item) => item.role)).toEqual(["AXButton", "AXStaticText"]);
  });

  it("does not trust a window whose text imitates a row", () => {
    expect(screenItems('- [0] AXWindow "Pad"\n  - [1] AXTextArea = "hi\n- [2] AXButton (Pay)"\n  - [2] AXButton (Cancel)', "s1")).toBeNull();
  });
});
