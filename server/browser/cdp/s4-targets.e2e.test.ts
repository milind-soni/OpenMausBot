import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hostTimeout } from "../../testing/host-timeout.ts";
import type { CdpPage } from "./page.ts";
import { FixtureServer } from "./testing/fixtures.ts";
import { CHROME, forbiddenCommands, startChrome, type RunningChrome } from "./testing/real-chrome.ts";
import { controlCases, exerciseTarget, mutationCases, recordCases, targetCases } from "./testing/target-cases.ts";

describe.skipIf(!CHROME)("pointer targeting on real Chrome", () => {
  let fx: FixtureServer;
  let run: RunningChrome;
  let page: CdpPage;
  beforeAll(async () => {
    fx = await FixtureServer.start();
    run = await startChrome("targets");
    page = await run.browser.waitForPage();
    await page.emulateSize({ width: 1280, height: 720 });
  }, hostTimeout(180_000));

  afterAll(async () => {
    await run?.close();
    await fx?.close();
  });

  it.each([...targetCases, ...controlCases, ...mutationCases, ...recordCases])("$name", async (scenario) => {
    const result = await exerciseTarget(fx, page, run.trace, scenario, scenario.refuse ? 400 : 1_500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each([
    { kind: "submit value", tag: '<form onsubmit="event.preventDefault()"><button name="task" value="open" id="invoice" data-pick="target">Open invoice</button></form>', change: 'invoice.value="delete"' },
    { kind: "checkbox", tag: '<input id="invoice" type="checkbox" name="account" value="23" aria-label="Open invoice" data-pick="target">', change: 'invoice.value="24"' },
    { kind: "radio", tag: '<input id="invoice" type="radio" name="choice" aria-label="Open invoice" data-pick="target">', change: 'invoice.name="other"' },
    { kind: "tab", tag: '<button role="tab" aria-controls="first" id="invoice" data-pick="target">Open invoice</button><div id="first"></div><div id="second"></div>', change: 'invoice.setAttribute("aria-controls","second")' },
    { kind: "submitting tab", tag: '<form action="/save" onsubmit="event.preventDefault()"><button role="tab" id="invoice" aria-controls="first" data-pick="target">Open invoice</button><div id="first"></div></form>', change: 'invoice.form.action="/remove"' },
    { kind: "menu item", tag: '<div role="menu"><div role="menuitem" id="invoice" aria-controls="first" data-pick="target">Open invoice</div></div>', change: 'invoice.setAttribute("aria-controls","second")' },
    { kind: "form owner", tag: '<form id="one"><button id="invoice" data-pick="target">Open invoice</button></form><form id="two"></form>', change: 'two.append(invoice)' },
    { kind: "link download", tag: '<a href="#invoice" id="invoice" data-pick="target">Open invoice</a>', change: 'invoice.setAttribute("download","file.txt")' },
    { kind: "account", tag: '<div role="group" id="account" aria-label="Birch"><button id="invoice" data-pick="target">Open invoice</button></div>', change: 'account.setAttribute("aria-label","Maple")' },
    { kind: "marked up cell", tag: '<table><tr><td><strong id="account">Birch</strong></td><td><button id="invoice" data-pick="target">Open invoice</button></td></tr></table>', change: 'account.textContent="Maple"' },
    { kind: "list item", tag: '<div role="listitem"><h3 id="name">Birch</h3><button id="invoice" data-pick="target">Open invoice</button></div>', change: 'document.getElementById("name").textContent="Maple"' },
    { kind: "article header", tag: '<article><header><h2 id="name">Birch</h2></header><button id="invoice" data-pick="target">Open invoice</button></article>', change: 'document.getElementById("name").textContent="Maple"' },
    { kind: "controlled panel", tag: '<button id="invoice" data-pick="target" aria-controls="first">Open invoice</button><div id="first"></div><div id="next"></div>', change: 'invoice.setAttribute("aria-controls","next")' },
    { kind: "new form", tag: '<form id="order" onsubmit="event.preventDefault()"></form><button id="invoice" data-pick="target">Open invoice</button>', change: 'invoice.setAttribute("form","order")' },
    { kind: "new panel", tag: '<button role="tab" id="invoice" data-pick="target">Open invoice</button><div id="first"></div>', change: 'invoice.setAttribute("aria-controls","first")' },
    { kind: "switch", tag: '<input role="switch" id="invoice" type="checkbox" name="account" value="23" aria-label="Open invoice" data-pick="target">', change: 'invoice.value="24"' },
  ])("rejects a changed action behind the same $kind label", async ({ kind, tag, change }) => {
    const afterSnapshot = change + ';invoice.dataset.pick="other"';
    const result = await exerciseTarget(fx, page, run.trace, { name: kind, html: tag, afterSnapshot, refuse: "stale-ref" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it("keeps an article action when its badge or a secondary heading updates", async () => {
    const html = `<article><h3>Birch <span aria-hidden="true" id="badge">3</span></h3>
      <section><h4 id="status">Recent</h4></section><button data-pick="target">Open invoice</button></article>`;
    const afterSnapshot = 'badge.textContent = "4"; document.getElementById("status").textContent = "Active"';
    const result = await exerciseTarget(fx, page, run.trace, { name: "badge", html, afterSnapshot }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each(["open", "closed"])("checks the destination of a submit button inside a shadow root with mode %s", async (mode) => {
    const html = `<div id="host" data-pick="target"></div><script>
      const root = host.attachShadow({mode: "${mode}"});
      root.innerHTML = '<form action="/save" onsubmit="event.preventDefault()"><button>Open invoice</button></form>';
      document.addEventListener("redirect", () => {
        root.querySelector("form").action = "/delete";
        host.dataset.pick = "other";
      });
    </script>`;
    const same = await exerciseTarget(fx, page, run.trace, { name: mode, html }, 500);
    expect(same, JSON.stringify(same)).toMatchObject({ passed: true, wrong: false });
    const afterSnapshot = 'document.dispatchEvent(new Event("redirect"))';
    const changed = await exerciseTarget(fx, page, run.trace, { name: mode, html, afterSnapshot, refuse: "stale-ref" }, 500);
    expect(changed, JSON.stringify(changed)).toMatchObject({ passed: true, wrong: false });
  });

  it.each(["open", "closed"])("confirms the actual press inside a nested %s root under a closed host", async (mode) => {
    const html = `<div id="host" data-pick="target"></div><script>
      const outer = host.attachShadow({ mode: "closed" });
      outer.innerHTML = '<section></section><button>Other</button>';
      const inner = outer.firstChild.attachShadow({ mode: "${mode}" });
      inner.innerHTML = '<button>Open invoice</button>';
      inner.addEventListener("click", event => { if (event.isTrusted) document.title = "Opened"; });
    </script>`;
    const result = await exerciseTarget(fx, page, run.trace, { name: mode, html }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
    expect(await page.evaluate("document.title")).toBe("Opened");
  });

  it.each(["#choice", 'text="Select this"', 'xpath=//button[@id="choice"]'])("uses the isolated frame directly for %s", async (selector) => {
    await page.navigate(fx.page("/isolated-query", `<button id="choice" onclick="if (event.isTrusted) document.title='Selected'">Select this</button>
      <button onclick="document.title='Wrong'">Something else</button>
      <script>
        document.querySelectorAll = document.createTreeWalker = document.evaluate = () => { throw Error("page method"); };
      </script>`));
    const start = run.trace.length;
    await page.click({ selector });
    const commands = run.trace.slice(start);
    expect(await page.evaluate("document.title")).toBe("Selected");
    expect(commands.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression === "document")).toHaveLength(0);
    expect(commands.some(({ method, params }) => method === "Runtime.callFunctionOn" && typeof params.executionContextId === "number")).toBe(true);
  });

  it.each([
    { selector: 'xpath=//button[@id="invoice"]' },
    { selector: '//button[normalize-space()="Open invoice"]' },
    { selector: "xpath=//button", refuse: "ambiguous" as const },
    { selector: "xpath=//button[@id='missing']", refuse: "not-found" as const },
    { selector: "xpath=//button[", refuse: "invalid-selector" as const },
    { selector: "xpath=//button[@id='invoice']/text()", refuse: "invalid-selector" as const },
    { selector: "xpath=count(//button)", refuse: "invalid-selector" as const },
  ])("resolves XPath only to a single element for $selector", async ({ selector, refuse }) => {
    const html = '<button id="invoice" data-pick="target">Open invoice</button><button data-pick="other">Refund</button>';
    const result = await exerciseTarget(fx, page, run.trace, { name: selector, html, selector, refuse }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each([
    { name: "three pixels of the edge", masks: '<aside style="left:103px;width:200px"></aside>' },
    { name: "a gap between covers", masks: '<aside style="left:75px;width:51px"></aside><aside style="left:141px;width:160px"></aside>' },
    { name: "only part of a remote frame", masks: '<aside style="left:103px;width:200px"></aside>', frame: "cross" as const },
  ])("finds a hit when the page exposes $name", async ({ name, masks, frame }) => {
    const subject = frame ? "<iframe></iframe>" : '<button data-pick="target" id="invoice">Open invoice</button>';
    const html = subject + masks.replaceAll("<aside", '<aside data-pick="other"') + "<style>aside{position:absolute;z-index:1;top:40px;height:100px}</style>";
    const result = await exerciseTarget(fx, page, run.trace, { name, html, frame }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each(["same", "cross"] as const)("checks a narrow opening above a %s frame without querying Chrome for each point", async (frame) => {
    const html = `<iframe style="width:400px;height:200px"></iframe>
      <aside data-pick="other" style="left:80px;width:50px"></aside>
      <aside data-pick="other" style="left:149px;width:125px"></aside>
      <style>aside{position:absolute;top:40px;height:100px;z-index:1}</style>`;
    const start = run.trace.length;
    const result = await exerciseTarget(fx, page, run.trace, { name: "gap over frame", html, frame }, 650);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
    expect(run.trace.slice(start).filter(item => item.method === "DOM.getNodeForLocation").length).toBeLessThan(10);
  });

  it.each([
    { name: "a menu action", html: '<div role="menu"><div data-pick="target" role="menuitem" id="invoice">Open invoice</div></div>' },
    { name: "a tab", html: '<div role="tablist"><div data-pick="target" role="tab" id="invoice">Open invoice</div></div>' },
    { name: "a disclosure", html: '<details><summary data-pick="target" id="invoice">Open invoice</summary></details>' },
    { name: "a visible caption with a fixed aria-label", html: '<button aria-label="Open invoice" data-pick="target" id="invoice">Open invoice</button>' },
  ])("does not press $name that changed on hover", async ({ name, html }) => {
    const script = '<script>invoice.onmouseenter=()=>{invoice.textContent="Delete";invoice.dataset.pick="other"}</script>';
    const result = await exerciseTarget(fx, page, run.trace, { name, html: html + script, selector: "#invoice", refuse: "stale-ref" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each(["table", "grid"])("checks the name of a recycled %s row without a row header", async (kind) => {
    const action = '<button id="invoice" data-pick="target">Open invoice</button>';
    const html = kind === "grid"
      ? `<div role="grid"><div role="row"><div role="gridcell" id="account">Birch</div><div role="gridcell">${action}</div></div></div>`
      : `<table><tr><td id="account">Birch</td><td>${action}</td></tr></table>`;
    const afterSnapshot = 'account.textContent="Maple";invoice.dataset.pick="other"';
    const result = await exerciseTarget(fx, page, run.trace, { name: "recycled row", html, afterSnapshot, refuse: "stale-ref" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it("hits the button around a covered caption and ignores an invisible copy", async () => {
    const html = `<button data-pick="other" style="visibility:hidden">Open invoice</button>
      <button id="invoice" data-pick="target"><span>Open invoice</span></button>
      <aside data-pick="other" style="position:absolute;left:121px;top:70px;width:118px;height:36px">Copied</aside>`;
    const result = await exerciseTarget(fx, page, run.trace, { name: "covered caption", html, selector: 'text="Open invoice"' }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it("waits through a delayed slide even when the pointer is still over the button", async () => {
    await page.mouse.move(2, 2);
    await page.navigate(fx.page("/pending-slide", `<title>Log</title>
      <div id="panel" style="position:absolute;left:40px;top:90px;transition:transform 100ms 650ms">
        <button id="pay" onclick="document.title+=1">Pay</button>
      </div>
      <script>
        pay.onpointerenter=()=>{ panel.style.transform='translateX(180px)' };
        addEventListener("pointerdown", event=>{
          document.title += event.isTrusted && event.target===pay && pay.getBoundingClientRect().left>=219.9 ? "ready" : "early";
        }, true);
      </script>`));
    await page.click({ selector: "#pay" }, { timeoutMs: 2_500 });
    expect(await page.evaluate("document.title")).toBe("Logready1");
  });

  it("waits through the pauses in a stepped layout transition before pressing", async () => {
    await page.mouse.move(2, 2);
    await page.navigate(fx.page("/stair", `<!doctype html><title>Log</title>
      <div id="panel" style="position:absolute;left:40px;top:90px;transition:width 480ms steps(2,end);width:150px">
        <button id="pay" style="position:absolute;right:0;width:150px" onclick="document.title+=1">Pay</button>
      </div>
      <script>
        pay.onpointerenter=()=>{panel.style.width="330px"};
        addEventListener("pointerdown", event=>{
          document.title += event.isTrusted && event.target===pay && pay.getBoundingClientRect().left===220 ? "ready" : "early";
        }, true);
      </script>`));
    await page.click({ selector: "#pay" }, { timeoutMs: 2_500 });
    expect(await page.evaluate("document.title")).toBe("Logready1");
  });

  it("allows a press during a fade and unrelated motion", async () => {
    const html = `<style>
      @keyframes fade { to { opacity: 0.8 } }
      @keyframes slide { to { transform: translateX(30px) } }
      #invoice:hover { animation: fade 5s }
      aside { animation: slide 5s }
      </style>
      <button id="invoice" data-pick="target">Open invoice</button><aside>Details</aside>`;
    const result = await exerciseTarget(fx, page, run.trace, { name: "decorative motion", html, selector: "#invoice" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it("keeps the named action when its decorative counter changes on hover", async () => {
    await page.navigate(fx.page("/counter", '<!doctype html><button onmouseenter="this.lastElementChild.textContent=2" onclick="document.title=42">Continue <span aria-hidden="true">1</span></button>'));
    const { tree } = await page.snapshot();
    const ref = /button "Continue\s*".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.evaluate("document.title")).toBe("42");
  });

  it.each(["Continue (3)", "Delete (3)", "Continue ($3)"])("checks the visible caption when a badge appears on hover — %s", async (caption) => {
    const html = `<button id="invoice" data-pick="target" aria-label="Continue">Continue</button>
      <script>invoice.onmouseenter=()=>{invoice.textContent=${JSON.stringify(caption)}}</script>`;
    const refuse = caption === "Continue (3)" ? undefined : "stale-ref" as const;
    const result = await exerciseTarget(fx, page, run.trace, { name: "badge", html, selector: "#invoice", refuse }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each([
    { change: 'invoice.textContent="Cancel subscription"', name: "different visible text" },
    { change: 'invoice.setAttribute("role","switch")', name: "different role" },
    { change: 'invoice.textContent="Open invoice (3)"', name: "numeric badge", valid: true },
  ])("checks a fixed accessible name against the snapshot after a $name", async ({ change, name, valid }) => {
    const html = '<button id="invoice" data-pick="target" aria-label="Open invoice">Open invoice</button>';
    const afterSnapshot = valid ? change : change + ';invoice.dataset.pick="other"';
    const result = await exerciseTarget(fx, page, run.trace, { name, html, afterSnapshot, refuse: valid ? undefined : "stale-ref" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it("refuses a tab whose role was removed after the snapshot", async () => {
    const html = '<button role="tab" id="invoice" data-pick="target">Open invoice</button>';
    const afterSnapshot = 'invoice.removeAttribute("role");invoice.dataset.pick="other"';
    const result = await exerciseTarget(fx, page, run.trace, { name: "removed tab", html, afterSnapshot, refuse: "stale-ref" }, 500);
    expect(result, JSON.stringify(result)).toMatchObject({ passed: true, wrong: false });
  });

  it.each(["aria-label", "aria-labelledby"])("identifies the original row by its %s header", async attribute => {
    const label = attribute === "aria-label" ? 'aria-label="Birch"' : 'aria-labelledby="account" aria-label="Fallback"';
    const html = '<span id="account">Birch</span><table><tr><th scope="row" ' + label + '>Account 23</th>' +
      '<td><button onclick="document.title+=1">Open</button></td></tr></table>';
    await page.navigate(fx.page("/row-" + attribute, html));
    const ref = /button "Open".*?ref=(e\d+)/u.exec((await page.snapshot()).tree)?.[1];
    expect(ref).toBeTruthy();
    await page.click({ ref: ref! });
    await page.evaluate(attribute === "aria-label" ? 'document.querySelector("th").ariaLabel="Maple"' : 'account.textContent="Maple"');
    await expect(page.click({ ref: ref! })).rejects.toMatchObject({ code: "stale-ref" });
    expect(await page.evaluate("document.title")).toBe("1");
  });

  it("does not inherit the outer row label inside a frame", async () => {
    const child = fx.page("/row-child", '<button onclick="parent.document.title=1">Open</button>');
    const html = '<table><tr><th scope="row">Birch</th><td><iframe src="' + child + '"></iframe></td></tr></table>';
    await page.navigate(fx.page("/row-parent", html));
    const ref = /button "Open".*?ref=(e\d+)/u.exec((await page.snapshot()).tree)?.[1];
    expect(ref).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.evaluate("document.title")).toBe("1");
  });

  it("leaves a checkbox alone when entry has already checked it", async () => {
    const html = '<!doctype html><title>Log</title><input id="box" type="checkbox" onmouseenter="this.checked=true" onpointerdown="document.title+=1">';
    await page.navigate(fx.page("/toggle", html));
    await page.mouse.move(300, 200);
    expect(await page.check({ selector: "#box" })).toEqual({ checked: true, changed: true });
    expect(await page.evaluate("document.title")).toBe("Log");
    expect(await page.evaluate("box.checked")).toBe(true);
  });

  it("does not toggle a checkbox back if it changed while the press was in flight", async () => {
    await page.navigate(fx.page("/late-check", '<input type="checkbox" id="box" onpointerdown="document.title=1">'));
    const click = page.mouse.clickHere.bind(page.mouse);
    const send = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      await page.evaluate("box.checked = true");
      await click(button, count);
    });
    try {
      await expect(page.check({ selector: "#box" })).rejects.toThrow(/click was blocked/u);
    } finally {
      send.mockRestore();
    }
    expect(await page.evaluate("[box.checked, document.title]")).toEqual([true, ""]);
  });

  it.each(["new", ""])("replaces a rich text selection collapsed during beforeinput with %j", async (text) => {
    const html = '<div id="topic" contenteditable onbeforeinput="getSelection().collapseToEnd()"><b>old</b> text</div>';
    await page.navigate(fx.page("/edit-rich", html));
    await page.fill({ selector: "#topic" }, text);
    expect(await page.evaluate("topic.textContent")).toBe(text);
  });

  it.each(["sibling", "target"])("checks delivery when the %s frame reloads after input", async frame => {
    const src = fx.page("/edit-child", '<input aria-label="Child">');
    await page.navigate(fx.page("/edit-parent", '<input id="topic" aria-label="Parent"><iframe src="' + src + '"></iframe>'));
    const tree = (await page.snapshot()).tree;
    const child = /textbox "Child".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(child, tree).toBeTruthy();
    const insert = page.keyboard.insertText.bind(page.keyboard);
    const send = vi.spyOn(page.keyboard, "insertText").mockImplementationOnce(async text => {
      await insert(text);
      await page.evaluate('new Promise(resolve => { const f = document.querySelector("iframe"); f.onload = () => resolve(true); f.src = f.src; })');
    });
    try {
      if (frame === "target") {
        await expect(page.fill({ ref: child! }, "new")).rejects.toThrow(/did not confirm the field edit/u);
      } else {
        await page.fill({ selector: "#topic" }, "new");
        expect(await page.evaluate("topic.value")).toBe("new");
      }
    } finally {
      send.mockRestore();
    }
  });

  it("refuses a delayed edit after another field takes focus", async () => {
    await page.navigate(fx.page("/delayed-edit", '<input id="topic" value="old"><input id="other" value="keep">'));
    const insert = page.keyboard.insertText.bind(page.keyboard);
    const send = vi.spyOn(page.keyboard, "insertText").mockImplementationOnce(async text => {
      await new Promise(resolve => setTimeout(resolve, 1_700));
      await page.evaluate("other.focus()");
      await insert(text);
    });
    try {
      await expect(page.fill({ selector: "#topic" }, "wrong")).rejects.toMatchObject({ code: "not-editable" });
    } finally {
      send.mockRestore();
    }
    expect(await page.evaluate("[topic.value, other.value]")).toEqual(["old", "keep"]);
  });

  it("fills the date and time controls by their own refs", async () => {
    await page.navigate(fx.page("/dates", '<input type="date" aria-label="Day"><input type="time" aria-label="Start"><input type="month" aria-label="Month">'));
    const { tree } = await page.snapshot();
    for (const [name, value] of [["Day", "2026-10-02"], ["Start", "11:45"], ["Month", "2026-10"]]) {
      const ref = tree.split("\n").find((line) => line.includes(`"${name}"`))?.match(/\[ref=(e\d+)\]/)?.[1];
      expect(ref, tree).toBeTruthy();
      await page.fill({ ref: ref! }, value);
    }
    expect(await page.evaluate('[...document.querySelectorAll("input")].map(input=>input.value)')).toEqual(["2026-10-02", "11:45", "2026-10"]);
  });

  it("keeps custom controls reachable after a long list of plain text", async () => {
    const list = "<p>Read the invoice</p>".repeat(200);
    await page.navigate(fx.page("/list", `${list}<div style="cursor:pointer">Manage</div><div onclick="this.textContent='Opened'">Open</div>`));
    const { tree } = await page.snapshot();
    expect(tree).toMatch(/\[ref=e\d+\] \[cursor=pointer\][:\s]+(?:- text: )?Manage/);
    const ref = /\[ref=(e\d+)\]: Open$/.exec(tree)?.[1];
    expect(ref).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.visibleText()).toContain("Opened");
  });

  it("waits for the child to receive the move when a fresh iframe misses the first one", async () => {
    fx.page("/remote-control", `<button style="margin:50px" onpointermove="this.dataset.ready='yes'"
      onpointerdown="document.title=this.dataset.ready||'early'">Export</button>`);
    await page.navigate(fx.page("/remote-owner", `<iframe src="${fx.crossSiteUrl("/remote-control")}"></iframe>`));
    const frameId = page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id;
    const { tree } = await page.snapshot();
    const ref = /"Export".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await page.mouse.move(2, 2);
    const move = vi.spyOn(page.mouse, "move").mockResolvedValueOnce(undefined);
    try {
      await page.click({ ref: ref! }, { timeoutMs: 1_000 });
      expect(move.mock.calls.length).toBeGreaterThan(1);
    } finally {
      move.mockRestore();
    }
    expect(await page.evaluate("document.title", { frameId })).toBe("yes");
  });

  it.each([
    { name: "retries a missed move", missed: true, hide: false },
    { name: "accepts a menu opening on entry", missed: false, hide: true },
  ])("frame hover $name", async ({ missed, hide }) => {
    fx.page("/remote-menu", `<button style="margin:50px" onpointerover="document.title='Menu'; this.hidden=${hide}">Actions</button>`);
    await page.navigate(fx.page("/menu-owner", `<iframe src="${fx.crossSiteUrl("/remote-menu")}"></iframe>`));
    const frameId = page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id;
    const { tree } = await page.snapshot();
    const ref = /"Actions".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await page.mouse.move(2, 2);
    const move = vi.spyOn(page.mouse, "move");
    if (missed) move.mockResolvedValueOnce(undefined);
    try {
      await page.hover({ ref: ref! }, { timeoutMs: 1_000 });
      expect(await page.evaluate("document.title", { frameId })).toBe("Menu");
      if (missed) expect(move.mock.calls.length).toBeGreaterThan(1);
    } finally {
      move.mockRestore();
    }
  });

  it.each([
    { cross: false, inside: true },
    { cross: true, inside: true },
    { cross: false, inside: false },
    { cross: true, inside: false },
  ])("stops a late cover at frame press (cross site $cross, inside $inside)", async ({ cross, inside }) => {
    const listen = `<script>document.addEventListener("pointerdown", e => document.title=e.target.id || "pressed", true)</script>`;
    const url = fx.page("/frame-press", `<button style="margin:40px" id="pay">Pay</button>${listen}`);
    await page.navigate(fx.page("/frame-page", `<iframe src="${cross ? fx.crossSiteUrl("/frame-press") : url}"></iframe>${listen}`));
    const frameId = page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id;
    const { tree } = await page.snapshot();
    const ref = /"Pay".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const click = page.mouse.clickHere.bind(page.mouse);
    const inject = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<button id="other" style="position:fixed;inset:0">Delete</button>')`,
        { frameId: inside ? frameId : page.frames.mainFrameId });
      if (cross && !inside) await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done()))))");
      await click(button, count);
    });
    try {
      await expect(page.click({ ref: ref! }, { timeoutMs: 900 })).rejects.toThrow(/changed/);
    } finally {
      inject.mockRestore();
    }
    expect(await page.evaluate("document.title")).toBe("");
    expect(await page.evaluate("document.title", { frameId })).toBe("");
  });

  it.each(["local", "remote", "mixed", "scaled"])("blocks a late cover in a %s intermediate frame", async layout => {
    const button = fx.page("/pay", '<button style="margin:30px" onpointerdown="document.title=42">Pay</button>');
    const leaf = layout === "local" ? button : fx.crossSiteUrl("/pay");
    const middle = fx.page("/billing", `<iframe src="${leaf}" style="margin:10px"></iframe>
      <script>for (const type of ["pointerdown", "click"]) document.addEventListener(type, () => document.title = "Wrong", true)</script>`);
    const outer = layout === "remote" ? fx.crossSiteUrl("/billing") : middle;
    const transform = layout === "scaled" ? "scale(.85) rotate(2deg)" : "none";
    await page.navigate(fx.page("/checkout", `<iframe width="450" height="240" src="${outer}"
      style="margin:50px;border-width:4px;transform:${transform}"></iframe>`));
    const { tree } = await page.snapshot();
    const ref = /"Pay".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const owner = page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id;
    const child = page.frames.all().find(frame => frame.parentId === owner)!.id;
    const click = page.mouse.clickHere.bind(page.mouse);
    const inject = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<button style="position:fixed;inset:0">Delete</button>');
        new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))`,
        { frameId: owner });
      await click(button, count);
    });
    try {
      await expect(page.click({ ref: ref! }, { timeoutMs: 1_200 })).rejects.toThrow(/changed/);
      expect(inject).toHaveBeenCalledTimes(1);
    } finally {
      inject.mockRestore();
    }
    expect(await page.evaluate("document.title", { frameId: owner })).toBe("");
    expect(await page.evaluate("document.title", { frameId: child })).toBe("");
  });

  it.each([
    { owners: "local", remote: false, inside: false },
    { owners: "local", remote: true, inside: false },
    { owners: "mixed", remote: true, inside: false },
    { owners: "mixed", remote: false, inside: false },
    { owners: "mixed", remote: false, inside: true },
    { owners: "remote", remote: false, inside: false },
    { owners: "mixed", remote: true, inside: true },
  ])("blocks a late cover through two rotated parents ($owners, remote $remote, inside $inside)", async ({ owners, remote, inside }) => {
    const listen = `<script>for (const type of ["pointerdown", "click"]) {
      document.addEventListener(type, event => document.title += " " + event.type + " " + event.target.id, true);
    }</script>`;
    const child = (path: string, body: string, cross = false) => {
      const url = fx.page(path, '<!doctype html><style>body{margin:0}</style>' + body + listen);
      return cross ? fx.crossSiteUrl(path) : url;
    };
    const small = owners !== "local";
    const size = small ? "width:139.5px;height:38.75px;margin:30.25px 41.6px" : "width:152px;height:42px;margin:22px";
    const margin = small ? "11.5px 13.3px" : "14px";
    const transform = small ? "rotate(7deg) scale(.67)" : "rotate(2deg) scale(.93)";
    const middle = small ? "rotate(-5deg) scale(.73)" : "rotate(-1deg) scale(.91)";
    const frame = (url: string, width: number, height: number, rotation = transform) =>
      `<iframe width="${width}" height="${height}" src="${url}" style="border:4px solid #ddd;margin:${margin};transform:${rotation}"></iframe>`;
    const leaf = child("/button", `<button id="goal" style="${size}">Open invoice</button>`, remote);
    const owner = child("/orders", frame(leaf, 320, 185), small);
    const outer = child("/accounts", frame(owner, 420, 270, middle), owners === "remote");
    await page.navigate(fx.page("/rotated", "<!doctype html>" + frame(outer, 520, 355)));
    const { tree } = await page.snapshot();
    const ref = /"Open invoice".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const target = page.frames.all().find(frame => frame.url === leaf)!.id;
    const frameId = inside ? target : page.frames.all().find(frame => frame.url === owner)!.id;
    const click = page.mouse.clickHere.bind(page.mouse);
    const inject = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<button id="other" style="position:fixed;inset:0">Other</button>');
        new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))`,
        { frameId });
      await click(button, count);
    });
    try {
      await expect(page.click({ ref: ref! }, { timeoutMs: 1_500 })).rejects.toThrow(/changed at pointerdown/u);
      expect(inject).toHaveBeenCalledTimes(1);
    } finally {
      inject.mockRestore();
    }
    expect(await page.evaluate("document.title", { frameId })).toBe("");
    expect(await page.evaluate("document.title", { frameId: target })).toBe("");
    await page.evaluate("document.querySelector('#other').remove()", { frameId });
    await page.click({ ref: ref! }, { timeoutMs: 1_500 });
    expect(await page.evaluate("document.title", { frameId: target })).toBe("pointerdown goal click goal");
  });

  it.each([false, true])("waits for an earlier frame timer after pointer entry (changed %s)", async changed => {
    fx.page("/queued-button", '<button id="open" style="margin:24px" onpointerdown="document.title=this.dataset.state">Open invoice</button>');
    const leaf = fx.crossSiteUrl("/queued-button");
    fx.page("/queued-section", `<iframe src="${leaf}" width="240" height="120"></iframe>`);
    await page.mouse.move(800, 560);
    await page.navigate(fx.page("/queued-timing", `<iframe width="400" height="260" src="${fx.crossSiteUrl("/queued-section")}"></iframe>`));
    const { tree } = await page.snapshot();
    const ref = /"Open invoice".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const frameId = page.frames.all().find(frame => frame.url === leaf)!.id;
    await page.evaluate(`(() => {
      const timer = globalThis.setTimeout.bind(globalThis);
      globalThis.setTimeout = (callback, ms, ...args) => timer(callback, Math.max(350, ms), ...args);
      const button = document.querySelector("button");
      button.dataset.state = "early";
      button.addEventListener("pointerover", () => setTimeout(() => {
        button.dataset.state = "ready";
        if (${changed}) button.textContent = "Delete invoice";
      }, 3), { once: true });
    })()`, { frameId });
    const click = page.click({ ref: ref! }, { timeoutMs: 2_000 });
    if (changed) await expect(click).rejects.toThrow(/changed/);
    else await click;
    expect(await page.evaluate("document.title", { frameId })).toBe(changed ? "" : "ready");
    expect(await page.evaluate("document.querySelector('button').dataset.state", { frameId })).toBe("ready");
  });

  it("finds a clear edge under covers at two different frame levels", async () => {
    const button = fx.page("/approve", `<style>body{margin:0}button{width:200px;height:65px}</style>
      <button onpointerdown="document.title=42">Approve</button>`);
    fx.page("/receipts", `<style>body{margin:0}iframe{border:none}</style><iframe src="${button}"></iframe>
      <div style="position:fixed;inset:0 auto 0 0;width:80px"></div>`);
    await page.navigate(fx.page("/expenses", `<style>body{margin:0}iframe{border:none}</style>
      <iframe src="${fx.crossSiteUrl("/receipts")}"></iframe><div style="position:fixed;inset:0 auto 0 80px;width:65px"></div>`));
    const { tree } = await page.snapshot();
    const ref = /"Approve".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const child = page.frames.all().find(frame => frame.url === button)!.id;
    await page.click({ ref: ref! }, { timeoutMs: 1_500 });
    expect(await page.evaluate("document.title", { frameId: child })).toBe("42");
  });

  it("allows subpixel frame drift while the pointer still hits the same button", async () => {
    const url = fx.page("/drifting", '<button onclick="document.title=42">Preview</button>');
    await page.navigate(fx.page("/frame-drift", `<iframe src="${url}"></iframe>`));
    const frameId = page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id;
    const { tree } = await page.snapshot();
    const ref = /"Preview".*ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    const move = page.mouse.move.bind(page.mouse);
    let shift = 0;
    const drift = vi.spyOn(page.mouse, "move").mockImplementation(async (x, y) => {
      await move(x, y);
      await page.evaluate(`document.querySelector("iframe").style.transform="translateX(${shift += .25}px)"`);
    });
    try {
      await page.click({ ref: ref! }, { timeoutMs: 400 });
      expect(await page.evaluate("document.title", { frameId })).toBe("42");
    } finally {
      drift.mockRestore();
    }
  });

  it.each(["pointerdown", "mousedown", "pointerup"])("blocks a retargeted link after %s without replaying the press", async (type) => {
    await page.navigate(fx.page("/late-link", `<!doctype html><title>Log</title>
      <a id="take" href="#view" onpointerdown="document.title+='!'" onclick="document.title+='Clicked'">Review</a>
      <script>take.addEventListener("${type}", () => take.href="#remove");</script>`));
    await expect(page.click({ selector: "#take" })).rejects.toThrow(/press may have taken effect/u);
    expect(await page.evaluate("[document.title,location.hash]")).toEqual(["Log!", ""]);
  });

  it.each([
    { framed: false, phase: "covered" },
    { framed: true, phase: "covered" },
    { framed: false, phase: "cancelled" },
    { framed: true, phase: "cancelled" },
    { framed: true, phase: "unchanged" },
  ])("checks the pending press until dispatch (framed $framed, $phase)", async ({ framed, phase }) => {
    const action = '<button style="margin:32px" onpointerdown="document.title=this.textContent">Review</button>';
    const direct = fx.page("/pending-action", action);
    await page.navigate(framed ? fx.page("/pending-owner", `<iframe src="${fx.crossSiteUrl("/pending-action")}"></iframe>`) : direct);
    const ref = /"Review".*ref=(e\d+)/u.exec((await page.snapshot()).tree)?.[1];
    expect(ref).toBeTruthy();
    const frameId = framed ? page.frames.all().find(frame => frame.parentId === page.frames.mainFrameId)!.id : page.frames.mainFrameId;
    const click = page.mouse.clickHere.bind(page.mouse);
    const cover = () => page.evaluate(`document.body.insertAdjacentHTML("beforeend",
      '<button style="position:fixed;inset:0" onpointerdown="document.title=this.textContent">Delete</button>')`, { frameId });
    const send = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      if (phase === "cancelled") throw new Error("dispatch cancelled");
      await new Promise(resolve => setTimeout(resolve, framed ? 380 : 1_700));
      if (phase === "covered") await cover();
      await click(button, count);
    });
    try {
      const result = page.click({ ref: ref! }, { timeoutMs: 2_000 });
      if (phase === "unchanged") await result;
      else await expect(result).rejects.toThrow(phase === "covered" ? /changed/ : /dispatch cancelled/);
    } finally {
      send.mockRestore();
    }
    if (phase === "cancelled") {
      await cover();
      await click("left", 1);
    }
    expect(await page.evaluate("document.title", { frameId })).toBe(phase === "covered" ? "" : phase === "unchanged" ? "Review" : "Delete");
  });

  it.each(["before", "after"])("keeps the destination check through a delay %s mouse release", async (when) => {
    await page.navigate(fx.page("/held-link", `<!doctype html><title>Log</title>
      <a id="take" href="#view" onpointerdown="document.title+='!';this.href='#remove'" onclick="document.title+='Clicked'">Review</a>`));
    const release = page.mouse.up.bind(page.mouse);
    const hold = vi.spyOn(page.mouse, "up").mockImplementationOnce(async options => {
      if (when === "before") await new Promise(resolve => setTimeout(resolve, 400));
      await release(options);
      if (when === "after") await new Promise(resolve => setTimeout(resolve, 400));
    });
    try {
      await expect(page.click({ selector: "#take" })).rejects.toThrow(/press may have taken effect/u);
    } finally {
      hold.mockRestore();
    }
    expect(await page.evaluate("[document.title,location.hash]")).toEqual(["Log!", ""]);
  });

  it("uses a rendered child when the link has display contents", async () => {
    await page.navigate(fx.page("/link-contents", `<!doctype html><title>Ready</title>
      <a id="link" href="#info" style="display:contents"><span>Details</span></a>
      <button onclick="document.title='Wrong'">Details</button>`));
    await page.click({ selector: "#link" }, { timeoutMs: 500 });
    expect(await page.evaluate("[document.title, location.hash]")).toEqual(["Ready", "#info"]);
  });

  it("refuses an independent action nested inside a display contents target", async () => {
    await page.navigate(fx.page("/link-nested", `<!doctype html><title>Ready</title>
      <a id="link" href="#info" style="display:contents"><button onpointerdown="document.title='Wrong'">Remove</button></a>`));
    await expect(page.click({ selector: "#link" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("[document.title, location.hash]")).toEqual(["Ready", ""]);
  });

  it("avoids an independent handler on a linked button with the same caption", async () => {
    for (const install of [
      "button.onclick = change",
      'button.addEventListener("click", change)',
      'button.addEventListener("pointerdown", change)',
    ]) {
      await page.navigate(fx.page("/linked-handler", `<!doctype html><title>Ready</title>
        <a id="card" href="#details" style="display:block;width:180px;height:52px">
          <button style="display:block;width:100%;height:100%">Details</button>
        </a><script>
          const button = document.querySelector("button");
          const change = () => document.title = "Wrong";
          ${install};
        </script>`));
      await expect(page.click({ selector: "#card" }, { timeoutMs: 500 })).rejects.toThrow();
      expect(await page.evaluate("[document.title, location.hash]")).toEqual(["Ready", ""]);
      await page.click({ selector: "button" }, { timeoutMs: 500 });
      expect(await page.evaluate("document.title")).toBe("Wrong");
    }
  });

  it("does not submit a form through a nested submit button covering the link", async () => {
    await page.navigate(fx.page("/nested-submit", `<!doctype html><title>Ready</title>
      <form id="order" onsubmit="event.preventDefault();document.title='Sent'"></form>
      <a id="details" style="display:block;width:180px;height:52px" href="#details">
        <button form="order" style="display:block;width:100%;height:100%" onpointerdown="document.title='Pressed'">Details</button>
      </a>`));
    await expect(page.click({ selector: "#details" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("[document.title, location.hash]")).toEqual(["Ready", ""]);
  });

  it("keeps an unbound button inside a link working but avoids a different action", async () => {
    await page.navigate(fx.page("/linked-action", `<!doctype html><title>Ready</title>
      <a id="card" href="#details" style="display:block;width:180px;height:52px" aria-label="Details">
        <button style="display:block;width:100%;height:100%">Details</button>
      </a>`));
    await page.click({ selector: "#card" }, { timeoutMs: 500 });
    expect(await page.evaluate("location.hash")).toBe("#details");
    await page.evaluate(`const button = document.querySelector("button");
      button.setAttribute("aria-label", "Cancel");
      button.addEventListener("click", () => document.title = "Wrong")`);
    await expect(page.click({ selector: "#card" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("document.title")).toBe("Ready");
  });

  it("binds a custom choice to its underlying form and value", async () => {
    await page.navigate(fx.page("/choice-binding", `<!doctype html><title>Ready</title>
      <form action="/signup"><label for="native">
        <span role="checkbox" aria-checked="false" onpointerdown="document.title='Pressed'">Alerts</span>
      </label><input type="checkbox" hidden id="native" name="alerts" value="daily" aria-label="Alerts"></form>`));
    const { tree } = await page.snapshot();
    const ref = /checkbox "Alerts".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree).toBeTruthy();
    await page.evaluate('document.querySelector("input").value = "hourly"');
    await expect(page.click({ ref: ref! }, { timeoutMs: 500 })).rejects.toThrow();
    expect(await page.evaluate("[document.title,document.querySelector('input').checked]")).toEqual(["Ready", false]);
  });

  it("allows a custom choice to activate its matching hidden input", async () => {
    await page.navigate(fx.page("/matching-check", `<!doctype html><title>Ready</title>
      <label><input type="checkbox" hidden><span role="checkbox" aria-checked="false" id="choice">Subscribe</span></label>
      <script>document.querySelector("input").onchange = e => choice.setAttribute("aria-checked", e.target.checked)</script>`));
    await page.click({ selector: "#choice" }, { timeoutMs: 500 });
    expect(await page.evaluate("[document.querySelector('input').checked, document.getElementById('choice').ariaChecked]")).toEqual([true, "true"]);
  });

  it("rejects a custom choice connected to a different field", async () => {
    await page.navigate(fx.page("/wrong-check", `<!doctype html><title>Ready</title>
      <label for="plan"><span role="checkbox" aria-checked="false" id="choice">Subscribe</span></label>
      <input type="checkbox" hidden id="plan" aria-label="Cancel" oninput="document.title='Wrong'">`));
    await expect(page.click({ selector: "#choice" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("[document.title,document.querySelector('input').checked]")).toEqual(["Ready", false]);
  });

  it("prevents an enclosing label from forwarding a custom action to another control", async () => {
    await page.navigate(fx.page("/enclosing-label", `<!doctype html><title>Ready</title>
      <label for="plan">
        <span role="button" tabindex="0" id="custom" onpointerdown="document.title='Pressed'">Details</span>
        <a href="#help" id="help">Help</a>
        <button id="more" onclick="document.title='Opened'">More</button>
      </label><input type="checkbox" id="plan" hidden>`));
    await expect(page.click({ selector: "#custom" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("[document.title, document.querySelector('input').checked]")).toEqual(["Ready", false]);
    await page.click({ selector: "#more" }, { timeoutMs: 500 });
    await page.click({ selector: "#help" }, { timeoutMs: 500 });
    expect(await page.evaluate("[document.title, location.hash, document.querySelector('input').checked]")).toEqual(["Opened", "#help", false]);
  });

  it("avoids a nested label that activates another control and keeps the rest of the card clickable", async () => {
    await page.navigate(fx.page("/plan-label", `<!doctype html><title>Ready</title>
      <input type="checkbox" id="plan" hidden>
      <div id="details" role="button" aria-label="Details" style="width:240px;height:64px"
        onclick="if (event.isTrusted) document.title='Opened'">
        <label for="plan" style="display:block;width:160px;height:64px;margin-left:40px"><span>Join</span></label>
      </div>`));
    await page.click({ selector: "#details" }, { timeoutMs: 500 });
    expect(await page.evaluate("[document.title, document.querySelector('input').checked]")).toEqual(["Opened", false]);
  });

  it("stops before pressing a card fully covered by an implicit label", async () => {
    await page.navigate(fx.page("/covered-implicit", `<!doctype html><title>Ready</title>
      <div id="card" role="button" style="width:220px;height:48px" onpointerdown="document.title='Pressed'">
        <label style="display:block;width:100%;height:100%"><input type="checkbox" hidden>Join</label>
      </div>`));
    await expect(page.click({ selector: "#card" }, { timeoutMs: 300 })).rejects.toThrow();
    expect(await page.evaluate("[document.title, document.querySelector('input').checked]")).toEqual(["Ready", false]);
  });

  it("allows a disclosure to expand and attach its panel on press", async () => {
    await page.navigate(fx.page("/expand", `<!doctype html><title>Ready</title>
      <button id="details" aria-expanded="false" onclick="if(event.isTrusted)document.title='Opened'">Details</button>
      <section id="panel" hidden>Invoice</section>
      <script>
        details.onpointerdown=()=>{
          panel.hidden=false;
          details.setAttribute("aria-expanded", "true");
          details.setAttribute("aria-controls", "panel");
        };
      </script>`));
    await page.click({ selector: "#details" });
    expect(await page.evaluate("document.title")).toBe("Opened");
  });

  it("reports a partial press and stops the background click when a cover appears before release", async () => {
    await page.navigate(fx.page("/release-race", `<!doctype html><title>Ready</title>
      <button id="review" onpointerdown="document.title='Pressed'; document.querySelector('aside').hidden=false">Review</button>
      <aside hidden style="position:fixed;inset:0">Another action</aside>
      <script>document.addEventListener("click", () => document.title = "Clicked", true)</script>`));
    await expect(page.click({ selector: "#review" })).rejects.toThrow(/after pointerdown/u);
    expect(await page.evaluate("document.title")).toBe("Pressed");
  });

  it("blocks delivery to an overlay inserted between verification and pointerdown", async () => {
    await page.navigate(fx.page("/racing-cover", `<button id="open">Open</button><script>
      window.addEventListener("pointerdown", e => document.body.dataset.aimed = e.target.id, true);
      for (const type of ["pointerdown", "mousedown", "click"]) document.addEventListener(type, e => {
        document.body.dataset.delivered = (document.body.dataset.delivered || "") + e.target.id;
      }, true);
    </script>`));
    const click = page.mouse.clickHere.bind(page.mouse);
    const inject = vi.spyOn(page.mouse, "clickHere").mockImplementationOnce(async (button, count) => {
      await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<button id="other" style="position:fixed;inset:0">Delete</button>')`);
      await click(button, count);
    });
    try {
      await expect(page.click({ selector: "#open" })).rejects.toThrow(/changed/);
    } finally {
      inject.mockRestore();
    }
    expect(await page.evaluate("document.body.dataset.aimed")).toBe("other");
    expect(await page.evaluate("document.body.dataset.delivered || ''")).toBe("");
    await page.click({ selector: "#other" });
    expect(await page.evaluate("document.body.dataset.delivered")).toBe("otherotherother");
  });

  it("does not send the second press of a double click to a replacement", async () => {
    await page.navigate(fx.page("/double", `<button id="open">Open</button><script>
      document.addEventListener("pointerdown", e => document.body.dataset.hits = (document.body.dataset.hits || "") + e.target.id);
      document.querySelector("button").onclick = e => e.target.outerHTML = '<button id="delete">Delete</button>';
    </script>`));
    await expect(page.click({ selector: "#open" }, { clickCount: 2, timeoutMs: 500 })).rejects.toThrow(/1 click/);
    expect(await page.evaluate("document.body.dataset.hits")).toBe("open");
  });

  it("checks the drag source after scrolling the destination into view", async () => {
    await page.navigate(fx.page("/drag-source", `<style>body{height:3600px}#to{margin-top:2400px}</style>
      <button draggable="true" id="from">From</button><div id="to">To</div>
      <script>document.addEventListener("pointerdown", e => document.title = e.target.id || "background")</script>`));
    await expect(page.drag({ selector: "#from" }, { selector: "#to" }, { timeoutMs: 500 })).rejects.toThrow();
    expect(await page.evaluate("document.title")).toBe("");
  });

  it("keeps form values masked when Chrome loses the frame during attribute lookup", async () => {
    await page.navigate(fx.page("/mask", '<input autocomplete="one-time-code" value="753951"><input value="Invoices">'));
    const lookup = vi.spyOn(page.frames, "inWorld").mockRejectedValueOnce(new Error("Frame gone"));
    try {
      const { tree } = await page.snapshot();
      expect(tree).toContain("••••");
      expect(tree).not.toContain("753951");
    } finally {
      lookup.mockRestore();
    }
    const next = await page.snapshot();
    expect(next.tree).toContain("Invoices");
    expect(next.tree).not.toContain("753951");
  });

  it("reads native choices in bulk and verifies a custom option on the same page", async () => {
    const choices = Array.from({ length: 350 }, (_, i) => `<option>Item ${i}</option>`).join("");
    await page.navigate(fx.page("/choices", `<!doctype html><title>Ready</title>
      <select multiple>${choices}</select>
      <div role="listbox"><div role="group" aria-label="Birch" id="account">
        <div role="option" aria-selected="false" onpointerdown="document.title='Pressed'">Details</div>
      </div></div>`));
    const start = run.trace.length;
    const { tree } = await page.snapshot();
    expect(tree).toContain("Item 349");
    expect(run.trace.slice(start).filter(item => item.method === "DOM.resolveNode").length).toBeLessThan(10);
    const ref = /option "Details".*?ref=(e\d+)/u.exec(tree)?.[1];
    expect(ref, tree.slice(-240)).toBeTruthy();
    await page.evaluate('document.getElementById("account").setAttribute("aria-label","Maple")');
    await expect(page.click({ ref: ref! })).rejects.toMatchObject({ code: "stale-ref" });
    expect(await page.evaluate("document.title")).toBe("Ready");
  });

  it("keeps visible custom controls after hidden items and masks sensitive values", async () => {
    const hidden = '<p tabindex="0">Draft</p>'.repeat(680);
    const notes = "<p>Invoice details</p>".repeat(340);
    await page.navigate(fx.page("/hidden-list", `<aside hidden>${hidden}</aside>${notes}
      <form action="/pay"><button id="pay">Pay</button><input value="174260" autocomplete="one-time-code"></form>
      <div style="cursor:pointer" onclick="document.title='opened'">Review invoice</div>`));
    const { tree } = await page.snapshot();
    expect(tree).not.toMatch(/174260|Draft/u);
    expect(tree).toContain("••••");
    const ref = /\[ref=(e\d+)\] \[cursor=pointer\]: Review invoice/u.exec(tree)?.[1];
    expect(ref, tree.slice(-240)).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.evaluate("document.title")).toBe("opened");
  });

  it("keeps the actions after a grid of static cells", async () => {
    const grid = "<table>" + ("<tr>" + "<td>0</td>".repeat(8) + "</tr>").repeat(46) + "</table>";
    await page.navigate(fx.page("/grid", `${grid}<div style="cursor:pointer" onclick="document.title='saved'">Save all</div>`));
    const { tree } = await page.snapshot();
    const ref = /\[ref=(e\d+)\] \[cursor=pointer\]: Save all/u.exec(tree)?.[1];
    expect(ref, tree.slice(-200)).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.evaluate("document.title")).toBe("saved");
  });

  it("finds controls after more than a thousand candidates without exposing secret fields", async () => {
    const notes = "<p>Invoice details</p>".repeat(1_200);
    const custom = '<div style="cursor:pointer" onclick="document.title=1">Send payment</div>';
    await page.navigate(fx.page("/many-controls", notes + custom + '<input value="709431" autocomplete="one-time-code">'));
    const { tree } = await page.snapshot();
    expect(tree).not.toContain("709431");
    expect(tree).toContain("••••");
    const ref = /\[ref=(e\d+)\] \[cursor=pointer\]: Send payment/u.exec(tree)?.[1];
    expect(ref).toBeTruthy();
    await page.click({ ref: ref! });
    expect(await page.evaluate("document.title")).toBe("1");
  });

  it("uses only permitted driver commands", () => {
    expect(forbiddenCommands(run.trace)).toEqual([]);
  });
});
