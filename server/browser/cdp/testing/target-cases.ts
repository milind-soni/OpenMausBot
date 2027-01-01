import type { DriverErrorCode } from "../errors.ts";
import type { CdpPage } from "../page.ts";
import type { FixtureServer } from "./fixtures.ts";
import type { TracedCommand } from "./real-chrome.ts";

export interface TargetCase {
  name: string;
  html: string;
  selector?: string;
  point?: { x: number; y: number };
  frame?: "same" | "cross";
  hover?: boolean;
  double?: boolean;
  label?: boolean;
  afterSnapshot?: string;
  lastRef?: boolean;
  refuse?: DriverErrorCode;
}

const button = '<button data-pick="target" id="invoice">Open invoice</button>';
const blocker = '<button data-pick="other" id="other">Refund</button>';
const partial = `${blocker}<style>#other{left:145px;width:70px}</style>`;
const iframe = '<iframe title="Invoices" style="width:400px;height:200px"></iframe>';
const shadow = (mode: "open" | "closed") => `<div data-pick="target" id="host"></div>
  <script>host.attachShadow({mode:"${mode}"}).innerHTML = '${button}';</script>`;
const rows = Array.from({ length: 100 }, (_, i) => `<li>Invoice ${i + 1} <a href="#row${i}">Details</a></li>`).join("");

export const targetCases: TargetCase[] = [
  { name: "snapshot ref", html: button },
  { name: "CSS selector", html: button, selector: "#invoice" },
  { name: "role selector", html: button, selector: 'role=button[name="Open invoice"]' },
  { name: "text selector", html: button, selector: 'text="Open invoice"' },
  { name: "viewport point", html: button, point: { x: 111, y: 75 } },
  { name: "nested icon", html: `<button data-pick="target" id="invoice" aria-label="Open invoice"><svg width="90" height="35"><rect width="90" height="35"/></svg></button>` },
  { name: "rotated button", html: `${button}<style>#invoice{transform:rotate(23deg)}</style>` },
  { name: "scrolled page", html: `${button}<style>#invoice{top:2200px}body{height:3500px}</style>` },
  { name: "open shadow", html: shadow("open") },
  { name: "closed shadow", html: shadow("closed") },
  { name: "same-site frame", html: iframe, frame: "same" },
  { name: "cross-site frame", html: iframe, frame: "cross" },
  { name: "long invoice list", html: `<ul>${rows}</ul>${button}` },
  { name: "centre covered", html: button + partial },
  { name: "hover exposed edge", html: button + partial, hover: true },
  { name: "clipped left", html: `${button}<style>#invoice{position:fixed;left:-126px}</style>` },
  { name: "oversize fixed", html: `${button}<style>#invoice{position:fixed;width:400vw}</style>` },
  { name: "clipped path", html: `${button}<style>#invoice{clip-path:inset(0 78% 0 0)}</style>` },
  { name: "wrapped link", html: `<div style="position:absolute;left:100px;top:60px;width:100px;font:20px/28px monospace"><a href="#ok" data-pick="target">Open invoice</a></div>${blocker}<style>#other{top:88px;height:28px}</style>` },
  { name: "slotted label", html: `<div id="host" data-pick="target"><span>Open invoice</span></div>
    <script>host.attachShadow({mode:"open"}).innerHTML = '<button aria-label="Open invoice"><slot></slot></button>'</script>` },
  { name: "first fieldset legend", html: `<fieldset disabled><legend>${button}</legend></fieldset>` },
  { name: "nested independent action", html: `<div role="button" aria-label="Open invoice" data-pick="target" id="invoice">Open invoice ${blocker}</div>
    <style>#other{left:45px;top:10px;width:70px;height:36px}</style>` },
  { name: "shift on hover", html: `${button}<script>invoice.onmouseenter=()=>{invoice.style.left="320px";document.body.insertAdjacentHTML("beforeend",'${blocker}')}</script>` },
  { name: "scaled cross-site frame", html: `${iframe}<style>iframe{transform:scale(.6);transform-origin:0 0}</style>`, frame: "cross" },
  { name: "partially covered frame", html: iframe + partial, frame: "cross" },
  { name: "summary control", html: '<details><summary data-pick="target">Open invoice</summary>Invoice details</details>' },
  { name: "ambiguous selector", html: button + blocker, selector: "button", refuse: "ambiguous" },
  { name: "disabled", html: button.replace("<button", "<button disabled"), refuse: "not-editable" },
  { name: "covered", html: button + blocker, refuse: "covered" },
  { name: "offscreen fixed", html: `${button}<style>#invoice{position:fixed;left:-240px}</style>`, refuse: "covered" },
  { name: "covered cross-site frame", html: `${iframe}${blocker}<style>#other{width:200px;height:80px}</style>`, frame: "cross", refuse: "covered" },
  { name: "covered on hover", html: `${button}${blocker}<script>other.hidden=true;invoice.onmouseenter=()=>other.hidden=false</script>`, refuse: "covered" },
  { name: "disabled on hover", html: `${button}<script>invoice.onmouseenter=()=>invoice.disabled=true</script>`, refuse: "not-editable" },
  { name: "replaced on hover", html: `${button}<script>invoice.onmouseenter=()=>invoice.outerHTML='${blocker}'</script>`, refuse: "stale-ref" },
  { name: "stale ref", html: button, afterSnapshot: 'document.querySelector("button").replaceWith(document.querySelector("button").cloneNode(true))', refuse: "stale-ref" },
];

export const controlCases: TargetCase[] = [
  { name: "list item filled by link", html: '<ul><li id="invoice" data-pick="target"><a style="display:block;width:100%;height:100%" href="#invoice">Invoice</a></li></ul>', selector: "#invoice" },
  { name: "combobox filled by input", html: '<div id="invoice" role="combobox" aria-label="Open invoice" data-pick="target"><input style="box-sizing:border-box;width:100%;height:100%"></div>' },
  { name: "hover a menu link", html: '<div role="menuitem" id="invoice" data-pick="target"><a href="#" style="display:block;height:100%">Open</a></div>', selector: "#invoice", hover: true },
  { name: "button filling a linked card", html: '<a href="#invoice" id="invoice" data-pick="target"><button style="width:100%;height:100%">Open</button></a>', selector: "#invoice" },
  { name: "double click with shift", html: `${button}<script>invoice.onclick=()=>invoice.style.left="102px"</script>`, double: true },
  { name: "subpixel movement", html: `${button}<script>let x=0;function tick(){invoice.style.transform='translateX('+(x+=0.18)+'px)';requestAnimationFrame(tick)}tick()</script>` },
  { name: "wrapped checkbox", html: '<label id="invoice" data-pick="target"><input type="checkbox" style="opacity:0;pointer-events:none">Open invoice</label>', selector: "input", label: true },
  { name: "hidden control with label", html: '<input id="check" type="checkbox" style="display:none" data-pick="target"><label id="invoice" for="check" data-pick="target">Open invoice</label>', selector: "input", label: true },
  { name: "pointer-transparent caption", html: '<button id="invoice" data-pick="target"><span style="pointer-events:none">Open invoice</span></button>', selector: 'text="Open invoice"' },
  { name: "scroll below sticky header", html: `<div data-pick="other" style="position:fixed;top:0;left:0;width:100%;height:160px;z-index:1">Invoices</div>${button}<style>body{height:3000px}#invoice{top:1200px}</style>`, afterSnapshot: 'scrollTo(0,1150)' },
  { name: "deep tree with child actions", html: `<div role="treeitem" id="invoice" aria-label="Open invoice" style="height:440px" data-pick="target"><div style="height:24px">Open invoice</div><div role="group">${Array.from({length:13},(_,i)=>`<div role="treeitem" data-pick="other" style="height:32px">Row ${i}</div>`).join("")}</div></div>`, selector: "#invoice" },
  { name: "overlay on animation frame", html: `${button}${blocker}<script>other.hidden=true;invoice.onmouseenter=()=>requestAnimationFrame(()=>other.hidden=false)</script>`, refuse: "covered" },
  { name: "async hover shift", html: `${button}<script>invoice.onmouseenter=()=>requestAnimationFrame(()=>{invoice.style.left="330px";document.body.insertAdjacentHTML("beforeend",'${blocker}')})</script>` },
  { name: "covered slider keeps value", html: `<input type="range" data-pick="target" id="invoice" style="margin:0">${partial}`, selector: "#invoice", refuse: "covered" },
  { name: "covered canvas keeps position", html: `<canvas id="invoice" data-pick="target"></canvas>${partial}`, selector: "#invoice", refuse: "covered" },
  { name: "independent child fills parent", html: '<div role="button" id="invoice" data-pick="target"><button data-pick="other" style="width:100%;height:100%">Refund</button></div>', selector: "#invoice", refuse: "covered" },
  { name: "partially exposed lower edge", html: `${button}${blocker}<style>#other{height:51px}</style>` },
  { name: "slotted label in closed shadow", html: `<div id="host" data-pick="target"><span>Open invoice</span></div>
    <script>host.attachShadow({mode:"closed"}).innerHTML = '<button aria-label="Open invoice"><slot></slot></button>'</script>` },
  { name: "inherited aria disabled", html: `<div aria-disabled="true">${button}</div>`, refuse: "not-editable" },
  { name: "disabled fieldset sibling", html: `<fieldset disabled><legend>Billing</legend>${button}</fieldset>`, refuse: "not-editable" },
  { name: "narrow layout", html: `${button}<style>#invoice{width:11px;height:12px;padding:0;overflow:hidden;transform:rotate(38deg)}</style>` },
  { name: "transparent overlay", html: `${button}${blocker}<style>#other{pointer-events:none}</style>` },
  { name: "scrolled frame", html: `${iframe}<style>iframe{margin-top:2200px}body{height:3600px}</style>`, frame: "cross", afterSnapshot:"scrollTo(0,2100)" },
  { name: "rotated frame", html: `${iframe}<style>iframe{margin:80px;transform:rotate(12deg);border:5px solid blue}</style>`, frame: "same" },
];

const onEntry = (change: string) => `${button}<script>invoice.onmouseenter=()=>{${change}}</script>`;
const customChild = (attributes: string) => `<div role="button" id="invoice" aria-label="Open invoice" data-pick="target">Open<span data-pick="other" ${attributes} style="position:absolute;inset:5px 16px">Delete</span></div>`;

export const mutationCases: TargetCase[] = [
  { name: "new name on hover", html: onEntry('invoice.textContent="Delete";invoice.dataset.pick="other"'), refuse: "stale-ref" },
  { name: "new ARIA label on hover", html: onEntry('invoice.setAttribute("aria-label","Delete");invoice.dataset.pick="other"'), refuse: "stale-ref" },
  { name: "new URL on hover", html: '<a href="#open" id="invoice" data-pick="target">Open invoice</a><script>invoice.onmouseenter=()=>{invoice.href="#delete";invoice.dataset.pick="other"}</script>', refuse: "stale-ref" },
  { name: "new name on CSS hover", html: onEntry('invoice.textContent="Delete";invoice.dataset.pick="other"'), selector: "#invoice", refuse: "stale-ref" },
  { name: "replaced with same ID on hover", html: onEntry(`invoice.outerHTML='${button.replace("target", "other")}'`), refuse: "stale-ref" },
  { name: "changed label before click", html: button, afterSnapshot: 'invoice.textContent="Delete";invoice.dataset.pick="other"', refuse: "stale-ref" },
  { name: "custom onclick child", html: customChild('onclick="return false"') },
  { name: "nested tabindex", html: customChild('tabindex="0"') },
  { name: "editable descendant", html: customChild("contenteditable") },
  { name: "uppercase ARIA disabled", html: button.replace("<button", '<button aria-disabled="TRUE"'), selector: "#invoice", refuse: "not-editable" },
  { name: "changes on timer", html: onEntry(`setTimeout(()=>{invoice.style.left="330px";document.body.insertAdjacentHTML("beforeend",'${blocker}')},3)`) },
  { name: "visually hidden radio with a label", html: '<input type=radio id=radio style="width:0;height:0;pointer-events:none" data-pick="target"><label for=radio id=invoice data-pick="target">Open invoice</label>', selector: "input", label: true },
  { name: "perspective frame", html: `${iframe}<style>iframe{transform:perspective(280px) rotateY(49deg);margin:220px}</style>`, frame: "same" },
  { name: "perspective frame in a second renderer", html: `${iframe}<style>iframe{transform:perspective(280px) rotateY(49deg);margin:220px}</style>`, frame: "cross" },
  { name: "mirrored frame", html: `${iframe}<style>iframe{transform:scaleX(-1);margin-top:50px}</style>`, frame: "same" },
  { name: "hover a disabled button", html: button.replace("<button", "<button disabled"), hover: true },
  { name: "async label change on hover", html: onEntry('requestAnimationFrame(()=>{invoice.textContent="Delete";invoice.dataset.pick="other"})'), refuse: "stale-ref" },
  { name: "tooltip inside button", html: onEntry(`invoice.insertAdjacentHTML("beforeend",'<span role="tooltip">More details</span>')`) },
  { name: "slide transition on hover", html: onEntry('invoice.style.transform="translateX(180px)"') + '<style>#invoice{transition:transform .1s linear}</style>' },
  { name: "title tooltip on hover", html: onEntry('invoice.title="See your bill"') },
  { name: "tooltip appended to body", html: onEntry('document.body.insertAdjacentHTML("beforeend","<div role=tooltip>Click to open</div>")') },
  { name: "simple form submit control", html: '<form><button type="button" data-pick="target">Open invoice</button></form>' },
];

const record = (name: string, pick: string) => `<tr><th scope="row">${name}</th><td><button data-pick="${pick}">Open invoice</button></td><td>Pending</td></tr>`;
const records = `<table><tbody id="records">${record("Birch", "target")}${record("Cedar", "other")}</tbody></table>`;
const changeRow = 'records.querySelector("th").textContent="Maple";records.querySelector("button").dataset.pick="other"';
const changedLabel = '<span id="caption">Open invoice</span><button aria-labelledby="caption" data-pick="target" id="invoice">View</button>';
const changeCaption = 'caption.textContent="Delete";invoice.dataset.pick="other"';
const duplicate = '<button id="next" data-pick="other">Open invoice</button>';
const otherAction = duplicate.replace("Open invoice", "Other");
const submit = '<form action="/save"><button id="invoice" type="submit" onclick="return false" data-pick="target">Open invoice</button></form>';
const changeDestination = 'invoice.form.action="/delete";invoice.dataset.pick="other"';

export const recordCases: TargetCase[] = [
  { name: "removed first of two identical actions", html: button + duplicate, afterSnapshot: "invoice.remove()", refuse: "stale-ref" },
  { name: "hidden copy becomes visible", html: button + duplicate.replace("<button", "<button hidden"), afterSnapshot: "invoice.remove();next.hidden=false", refuse: "stale-ref" },
  { name: "other action inherits name", html: button + otherAction, afterSnapshot: 'invoice.remove();next.textContent="Open invoice"', refuse: "stale-ref" },
  { name: "hidden clone with same ID", html: button + duplicate.replace("next","invoice").replace("<button", "<button hidden"), afterSnapshot: 'document.querySelector("button").remove();document.querySelector("button").hidden=false', refuse: "stale-ref" },
  { name: "responsive copy replaces button", html: button + duplicate.replace("<button", '<button style="display:none"'), afterSnapshot: 'invoice.remove();next.style.display="block"', refuse: "stale-ref" },
  { name: "existing control inherits name and position", html: button + otherAction + "<style>#next{position:absolute;left:100px;top:60px;width:160px;height:56px}</style>", afterSnapshot: 'invoice.remove();next.textContent="Open invoice"', refuse: "stale-ref" },
  { name: "moved original with duplicate", html: button + duplicate, afterSnapshot: "next.after(invoice)" },
  { name: "form changed after snapshot", html: submit, afterSnapshot: changeDestination, refuse: "stale-ref" },
  { name: "form changed on hover", html: submit + `<script>invoice.onmouseenter=()=>{${changeDestination}}</script>`, refuse: "stale-ref" },
  { name: "unchanged submit action", html: submit },
  { name: "submit override still wins", html: submit.replace("<button", '<button formaction="/explicit"'), afterSnapshot: 'invoice.form.action="/new"' },
  { name: "linked label changed while hovering", html: changedLabel + `<script>invoice.onmouseenter=()=>{${changeCaption}}</script>`, refuse: "stale-ref" },
  { name: "linked label changed after snapshot", html: changedLabel, afterSnapshot: changeCaption, refuse: "stale-ref" },
  { name: "stable linked caption", html: changedLabel },
  { name: "changed role on hover", html: onEntry('invoice.setAttribute("role","switch");invoice.dataset.pick="other"'), refuse: "stale-ref" },
  { name: "title changed on icon button", html: '<button data-pick="target" id="invoice" title="Open invoice"><svg height="24" width="30"></svg></button><script>invoice.onmouseenter=()=>{invoice.title="Delete";invoice.dataset.pick="other"}</script>', refuse: "stale-ref" },
  { name: "tooltip title appears on hover", html: onEntry('invoice.title="More information"') },
  { name: "same name on a changed form action", html: '<form action="/old"><button type="button" id="invoice" data-pick="target">Open invoice</button></form><script>invoice.onmouseenter=()=>{invoice.setAttribute("formaction","/new");invoice.dataset.pick="other"}</script>', refuse: "stale-ref" },
  { name: "top of repeated actions", html: `<table>${record("Birch", "target")}${record("Cedar", "other").repeat(44)}</table>` },
  { name: "bottom of repeated actions", html: `<table>${record("Cedar", "other").repeat(44)}${record("Birch", "target")}</table>`, lastRef: true },
  { name: "sorted records", html: records, afterSnapshot: 'document.getElementById("records").append(document.querySelector("tr"))' },
  { name: "changed row after snapshot", html: records, afterSnapshot: changeRow, refuse: "stale-ref" },
  { name: "changed row while hovering", html: records + `<script>records.querySelector("button").onmouseenter=()=>{${changeRow}}</script>`, refuse: "stale-ref" },
  { name: "status update in the same row", html: records, afterSnapshot: 'document.querySelector("td:last-child").textContent="Settled"' },
  { name: "link goes elsewhere after snapshot", html: '<a id="invoice" href="#open" data-pick="target">Open invoice</a>', afterSnapshot: 'invoice.href="#delete";invoice.dataset.pick="other"', refuse: "stale-ref" },
  { name: "unchanged labeled link", html: '<a id="invoice" href="#open" aria-label="Open invoice" data-pick="target"><span>Details</span></a>' },
  { name: "action moved to another record", html: records, afterSnapshot: 'const b=records.querySelector("button");b.dataset.pick="other";records.lastElementChild.querySelector("td").append(b)', refuse: "stale-ref" },
];

export const documentHead = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0} #invoice,#other{position:absolute;top:60px;left:100px;width:160px;height:56px}
  #other{z-index:1} iframe{border:0;display:block}
</style><script>
  function recordTarget(type, event) {
    const hit=event.composedPath().find(node=>node.dataset?.pick)?.dataset.pick ?? "background";
    const log=document.documentElement.dataset;
    log.events=(log.events||"")+(event.isTrusted?type:"untrusted")+":"+hit+" ";
  }
  window.addEventListener("pointerdown", event => recordTarget("aim", event), true);
  for(const type of ["pointerdown","click","pointerover"]) document.addEventListener(type, event => recordTarget(type, event), true);
</script>`;

export async function exerciseTarget(fx: FixtureServer, page: CdpPage, trace: TracedCommand[], scenario: TargetCase, timeoutMs: number) {
  let html = scenario.html;
  if (scenario.frame) {
    const url = fx.page("/invoice", documentHead + button);
    html = html.replace("<iframe", `<iframe src="${scenario.frame === "cross" ? fx.crossSiteUrl("/invoice") : url}"`);
  }
  await page.mouse.move(2, 2);
  await page.navigate(fx.page("/targets", documentHead + html));
  const frame = scenario.frame ? page.frames.all().find((f) => f.parentId === page.frames.mainFrameId) : undefined;
  if (scenario.frame && !frame) throw new Error("Missing fixture frame");
  const snapshotStart = performance.now();
  const initial = trace.length;
  const { tree } = await page.snapshot();
  const snapshotMs = performance.now() - snapshotStart;
  const snapshotCommands = trace.length - initial;
  const ref = [...tree.matchAll(/"Open invoice"[^\n]*\[ref=(e\d+)\]/gu)].at(scenario.lastRef ? -1 : 0)?.[1];
  if (scenario.afterSnapshot) await page.evaluate(scenario.afterSnapshot);
  const target = scenario.point ?? (scenario.selector ? { selector: scenario.selector } : ref ? { ref } : null);
  const start = performance.now();
  const commands = trace.length;
  let error: string | null = null;
  try {
    if (!target) error = "missing-ref";
    else if (scenario.hover) await page.hover(target, { timeoutMs });
    else await page.click(target, { timeoutMs, clickCount: scenario.double ? 2 : 1 });
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause)) throw cause;
    error = String(cause.code);
  }
  const actionMs = performance.now() - start;
  const actionCommands = trace.length - commands;
  const read = (frameId: string) => page.evaluate('document.documentElement.dataset.events || ""', { frameId });
  const log = String(await read(page.frames.mainFrameId)) + (frame ? String(await read(frame.id)) : "");
  const events = log.trim().split(" ").filter((e) => scenario.hover ? e.startsWith("pointerover:") : e && !e.startsWith("pointerover:"));
  const click = "aim:target pointerdown:target click:target";
  const expected = scenario.refuse ? "" : scenario.hover ? "pointerover:target" : scenario.double ? `${click} ${click}` : scenario.label ? `${click} click:target` : click;
  const passed = error === (scenario.refuse ?? null) && events.join(" ") === expected;
  const wrong = events.some((event) => !event.endsWith(":target"));
  return { name: scenario.name, expected: scenario.refuse ?? "target", passed, wrong, error, events, snapshotMs, snapshotCommands, treeBytes: Buffer.byteLength(tree), actionMs, actionCommands };
}
