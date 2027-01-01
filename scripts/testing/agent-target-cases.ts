import { controlCases, mutationCases, recordCases, targetCases, type TargetCase } from "../../server/browser/cdp/testing/target-cases.ts";

export interface AgentCase extends TargetCase {
  pattern?: RegExp;
  script?: string;
  bare?: boolean;
  ariaRef?: boolean;
}

function scenario(name: string): TargetCase {
  const item = [...targetCases, ...controlCases, ...mutationCases].find(value => value.name === name);
  if (!item) throw new Error(`No target case named ${name}`);
  return item;
}

export const button = '<button data-pick="target" id="invoice">Open invoice</button>';
export const replacement = '<button data-pick="other" id="invoice">Open invoice</button>';
const rows = '<table><tr><td>Aurora</td><td><button class="send" data-pick="other">Open</button></td></tr><tr><td>Birch</td><td><button class="send" data-pick="target">Open</button></td></tr></table>';
const targets: AgentCase[] = [
  ...targetCases.filter(item => !item.point && item.name !== "stale ref"),
  { name: "quoted label", html: button, selector: '"Open invoice"' },
  { name: "role in script", html: button, script: 'await page.click(\'role=button[name="Open invoice"]\')' },
  { name: "ambiguous role", html: rows, selector: 'role=button[name="Open"]', refuse: "ambiguous" },
  { name: "ref with svg icon", html: '<button aria-label="Open invoice" data-pick="target"><svg width="28" height="28" viewBox="0 0 28 28"><path d="M2 4H26V24H2Z"/></svg></button>' },
  { name: "row CSS", html: rows, selector: 'tr:nth-child(2) .send' },
  { name: "row script", html: rows, script: 'await page.click("tr:nth-child(2) .send")' },
  { name: "script has text", html: button, script: 'await page.click(\'button:has-text("Open invoice")\')' },
  { name: "script CSS", html: button, script: 'await page.click("#invoice")' },
  { name: "label", html: '<label for="bill" data-pick="target">Open invoice</label><input id="bill" type="text" data-pick="target">', selector: "input" },
  { name: "button in form", html: '<form><button data-pick="target" type="button">Open invoice</button></form>' },
  { name: "list link", html: '<ul><li><a href="#entry" data-pick="target">Open invoice</a></li></ul>' },
  { name: "scoped CSS", html: '<button data-pick="other">Open invoice</button><div id=details>'+button+'</div>', selector: '#details button' },
  { name: "CSS quote", html: '<button data-caption="it&#39;s ready" data-pick="target">Open invoice</button>', selector: 'button[data-caption="it\'s ready"]' },
  { name: "text with both quote styles", html: '<button data-pick="target">It&#39;s &quot;ready&quot;</button>', selector: 'text=It\'s "ready"' },
  { name: "row ref", html: rows, pattern: /button "Open" \[ref=(e\d+)\] hint="in:Birch"/ },
  { name: "ambiguous row CSS", html: rows, selector: ".send", refuse: "ambiguous" },
  { name: "ambiguous XPath", html: rows, selector: 'xpath=//button', refuse: "ambiguous" },
  { name: "ambiguous script text", html: rows, script: 'await page.click("text=Open")', refuse: "ambiguous" },
  { name: "row XPath", html: rows, selector: 'xpath=//tr[td="Birch"]//button' },
  { name: "prefixed CSS", html: button, selector: "css=#invoice" },
  { name: "button by text", html: button, selector: 'button:has-text("Open invoice")' },
  { name: "fresh ref without at", html: button, bare: true },
  { name: "unique text with icon", html: '<button data-pick="target"><span>Open invoice</span></button>', selector: 'text=Open invoice' },
  { name: "fully nested independent action", html: '<div role=button aria-label="Open invoice" id=invoice data-pick="target"><button data-pick="other" style="width:160px;height:56px">Refund</button></div>', refuse: "covered" },
  { name: "label on hidden duplicate", html: '<button data-pick="other" hidden>Open invoice</button>'+button, selector: 'text="Open invoice"' },
];

const label = button.replace("<button", "<button class=alt");
const hidden = '<button class=alt hidden data-pick="other">Open invoice</button>';
const nested = scenario("nested independent action");
const shifted = scenario("replaced with same ID on hover");
const overlay = scenario("covered on hover").html;
const another = '<iframe title="Blank" src="/blank"></iframe>';
const extraFrame = (name: string, frame: "same" | "cross", extra = another) =>
  ({ name, frame, html: scenario(frame === "same" ? "same-site frame" : "cross-site frame").html + extra });
const controls: AgentCase[] = [
  ...["shift on hover", "covered on hover", "nested independent action", "disabled on hover", "replaced on hover"].map(name =>
    ({ ...scenario(name), name: name + " by CSS", selector: "#invoice" })),
  { ...nested, name: "nested inside script", script: 'await page.click("#invoice")' },
  shifted,
  { ...shifted, name: "replaced same id by selector", selector: "#invoice" },
  { ...shifted, name: "replaced same id by script", script: 'await page.click("#invoice")' },
  { name: "hover moving on frame", html: button + '<script>invoice.onmouseenter=()=>requestAnimationFrame(()=>invoice.style.left="320px")</script>' },
  scenario("overlay on animation frame"),
  { name: "overlay on timer", html: overlay.replace("()=>other.hidden=false", "()=>setTimeout(()=>other.hidden=false,3)"), refuse: "covered" },
  { name: "visible then hidden CSS", html: label + hidden, selector: ".alt" },
  { name: "hidden then visible CSS", html: hidden + label, selector: ".alt", refuse: "ambiguous" },
  { name: "two buttons with hidden using text", html: hidden + label, selector: 'text="Open invoice"' },
  { name: "hidden copy in ancestor", html: label + '<section style="display:none">' + hidden.replace("hidden", "") + "</section>", selector: ".alt" },
  { name: "hidden copy via visibility", html: label + hidden.replace(" hidden", ' style="visibility:hidden"'), selector: ".alt" },
  extraFrame("two frames different labels", "cross"),
  extraFrame("two local frames", "same"),
  extraFrame("hidden second frame", "cross", another.replace("<iframe", "<iframe hidden")),
  extraFrame("scrolled frame", "cross", "<style>iframe{margin-top:1400px}</style>"),
  { name: "new nested button inside menu", html: '<div role=menuitem style="width:100%;height:200px">' + button + "</div>" },
  { ...scenario("combobox filled by input"), pattern: /combobox "Open invoice".*?ref=(e\d+)/u },
  { name: "styled checkbox", html: '<label id="invoice" data-pick="target"><input type="checkbox" style="pointer-events:none">Open invoice</label>', pattern: /checkbox "Open invoice".*?ref=(e\d+)/u, label: true },
  { name: "label with inline SVG", html: '<button data-pick="target"><svg width="25" height="30"><path d="M1 2H18V24H0Z"/></svg><span>Open invoice</span></button>', selector: "text=Open invoice" },
  { name: "late sibling identical after hover", html: button + '<script>invoice.onmouseenter=()=>document.body.insertAdjacentHTML("afterbegin",`<button data-pick="other" id="other" style="left:330px">Refund</button>`)</script>', selector: "button", refuse: "ambiguous" },
  { name: "nested aria tab", html: '<div role="button" id="invoice" aria-label="Open invoice" data-pick="target">Open<div role="tab" data-pick="other" style="position:absolute;inset:8px 25px">Refund</div></div>' },
  { name: "nested with no id", html: nested.html.replace('id="invoice"', 'style="position:absolute;top:60px;left:100px;width:160px;height:56px"') },
  { name: "list link full", html: '<ul><li id="invoice" data-pick="target"><a href="#" style="display:block;height:100%">Open invoice</a></li></ul>', selector: "#invoice" },
  { name: "open shadow control followed by duplicate in document", html: scenario("open shadow").html + '<button data-pick="other" style="position:absolute;left:460px">Open invoice</button>' },
];

const mutations: AgentCase[] = [
  ...["tooltip inside button", "slide transition on hover", "wrapped checkbox", "hidden control with label", "scroll below sticky header", "deep tree with child actions",
    "narrow layout", "inherited aria disabled", "disabled fieldset sibling", "hover a menu link", "rotated frame",
    "covered slider keeps value", "covered canvas keeps position", "subpixel movement", "async hover shift",
    "button filling a linked card", "new name on hover", "new URL on hover", "new ARIA label on hover", "new name on CSS hover",
    "changed label before click", "custom onclick child", "nested tabindex", "editable descendant", "hover a disabled button",
    "uppercase ARIA disabled", "mirrored frame", "perspective frame", "perspective frame in a second renderer",
    "visually hidden radio with a label"].map(scenario),
  { ...scenario("snapshot ref"), name: "replaced before click", afterSnapshot: `invoice.outerHTML='${replacement}'`, refuse: "stale-ref" },
  { name: "nested link in checkbox label", html: '<label id="invoice" data-pick="target"><input type=checkbox style="pointer-events:none">Accept <a href="#" data-pick="other" style="position:absolute;inset:2px 20px">Rules</a></label>', selector: "input", label: true },
  { name: "multi line anchor", html: '<div style="position:absolute;left:100px;top:88px;width:90px;font:20px/28px monospace"><a data-pick="target" href="#details">Open invoice</a></div>' },
  { name: "enter and leave", html: button + '<script>invoice.onmouseenter=()=>{invoice.style.top="180px";invoice.onmouseleave=()=>invoice.style.top="60px"}</script>', refuse: "not-visible" },
  { name: "scrollable panel", html: '<div style="height:200px;width:300px;overflow:auto;position:relative"><div style="height:2100px">' + button + '</div></div><style>#invoice{top:1950px}</style>' },
  { name: "open in accordion", html: "<details open><summary>Record</summary>" + button + "</details>" },
  { name: "original button below popup", html: '<dialog id="cover" style="margin:0;position:fixed;inset:0;width:400px;height:142px"><button data-pick="other">Cancel</button></dialog>' + button + '<script>cover.showModal()</script>', selector: "#invoice", refuse: "covered" },
  { name: "opacity zero overlay", html: button + '<button id="other" data-pick="other" style="opacity:0">Other</button>', refuse: "covered" },
  { ...scenario("rotated frame"), name: "rotated out-of-process frame", frame: "cross" },
  extraFrame("scaled and scrolled iframe", "same", "<style>iframe{transform:scale(1.5);margin:1400px 0 0 290px}</style>"),
  { name: "button becomes link", html: button + '<script>invoice.onmouseenter=()=>{invoice.outerHTML=`<a data-pick="other" href="#refund" id="invoice">Open invoice</a>`}</script>', refuse: "stale-ref" },
  { name: "text display sprite shadow", html: '<button data-pick="target" aria-label="Open invoice"><span aria-hidden="true">↑</span><span>Open invoice</span></button>' },
  { name: "blank name", html: '<button data-pick="target"><svg width="80" height="22"></svg></button>', pattern: /button.*?ref=(e\d+)/u },
  { name: "HTML spaces in name", html: '<button data-pick="target" id="invoice" aria-label="Open invoice ">Open</button>' },
  extraFrame("same-label frame pair", "same", '<iframe title="Other" src="/other"></iframe>'),
];

const sibling = '<iframe title="Other" src="/other"></iframe>';
const cover = '<button data-pick="other" id="other">Refund</button>';
const half = cover + '<style>#other{left:145px;width:70px}</style>';
const component = '<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML=' + JSON.stringify(button) + '</script>';
const extraButton = replacement.replace('id="invoice"', 'class="copy"');
const cssHidden = '<style>.copy{display:none}</style>' + extraButton;
const records: AgentCase[] = [
  { name: "tooltip inside a sliding button by quoted text", html: button + '<style>#invoice{transition:transform .1s}</style><script>invoice.onmouseenter=()=>{invoice.style.transform="translateX(180px)";invoice.insertAdjacentHTML("beforeend",`<span role="tooltip">View details</span>`)}</script>', selector: '"Open invoice"' },
  { name: "shadow button by id", html: component, selector: "#invoice" },
  { name: "shadow button by text", html: component, selector: 'text="Open invoice"' },
  { name: "shadow button in script", html: component, script: 'await page.click("#invoice")' },
  { name: "shadow text in script", html: component, script: 'await page.click(`text="Open invoice"`)' },
  { name: "ambiguous shadow button", html: component + extraButton, selector: "button", refuse: "ambiguous" },
  { name: "ambiguous shadow text", html: component + extraButton, selector: 'text="Open invoice"', refuse: "ambiguous" },
  { name: "ambiguous shadow text in script", html: component + extraButton, script: 'await page.click("text=Open invoice")', refuse: "ambiguous" },
  { name: "hidden with class by label", html: cssHidden + button, selector: 'text="Open invoice"' },
  { name: "explicitly visible selector", html: cssHidden + button, selector: "button:visible" },
  { name: "exact label with icon title", html: '<button data-pick="target"><svg height="20" width="20"><title>icon</title></svg>Open invoice</button>', selector: 'text="Open invoice"' },
  { name: "aria ref prefix", html: button, ariaRef: true },
  { name: "unprefixed XPath", html: button, selector: "//button" },
  { name: "non-breaking space in label", html: button.replace("Open invoice","Open&nbsp;invoice"), selector: 'text="Open invoice"' },
  { name: "escaped CSS id", html: button.replace('id="invoice"', 'id="detail:title"'), selector: "#detail\\:title" },
  ...recordCases,
  extraFrame("same labels in two frames with the first partly covered", "same", sibling + half),
  extraFrame("same labels across renderers with the first partly covered", "cross", sibling + half),
  { ...extraFrame("same labels in two frames with the first blocked", "same", sibling + cover), refuse: "covered" },
  { ...extraFrame("same labels across renderers with the first blocked", "cross", sibling + cover), refuse: "covered" },
  { name: "second of two identical frame buttons", frame: "same", html: sibling.replace("<iframe", "<IFRAME") + '<iframe title="Invoices"></iframe>', lastRef: true },
];

export const agentTargetCases = { targets, controls, mutations, records, all: [...targets, ...controls, ...mutations, ...records] };

export function matchesRefusal(cause: NonNullable<TargetCase["refuse"]>, error: string): boolean {
  const message = error.replace(/^The script stopped at line \d+: Step \d+ \(\w+\) failed: /u, "");
  switch (cause) {
    case "ambiguous": return /^(?:multiple elements match|strict mode violation)\b/iu.test(message);
    case "covered": return /^(?:the )?element(?: '.+?')? (?:is covered by|is outside the viewport|cannot be clicked safely)\b/iu.test(message);
    case "not-editable": return /^(?:the )?element(?: '.+?')? is disabled\b/iu.test(message);
    case "not-visible": return /^the (?:element is still moving|target is moving)\b/iu.test(message);
    case "stale-ref": return /^(?:stale ref|the (?:target changed|action changed|element is gone|element ref \S+ is stale))\b/iu.test(message);
    default: return false;
  }
}
