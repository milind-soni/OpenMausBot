import { t } from "./i18n";

export type Template = "stays" | "charges" | "plan";

export function templates() {
  return [
    { value: "stays", label: t("resultTemplate.stays") },
    { value: "charges", label: t("resultTemplate.charges") },
    { value: "plan", label: t("resultTemplate.plan") },
  ] as const;
}

export function templatePrompt(kind: Template): string {
  if (kind === "charges") return t("resultTemplate.chargePrompt");
  if (kind === "plan") return t("resultTemplate.planPrompt");
  return t("resultTemplate.stayPrompt");
}

export const exampleStays = [
  ["Casa Azul", 14400, 600],
  ["The Loft", 15600, 600],
  ["Palm House", 12000, 5400],
] as const;

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Only fixed examples and escaped labels enter the exported document. Never serialize the preview or the sender's draft.
export function stayCalculator(): string {
  const h = escapeHtml;
  const input = (label: string, attributes: string, example: string | number) =>
    `<label>${h(label)}<input required autocomplete="off" dir="auto" ${attributes} data-example="${h(String(example))}"></label>`;
  const amount = 'type="number" inputmode="decimal" min="0" max="999999999" step="any"';
  const rows = exampleStays.map(([name, base, fees], index) => `
    <section ${index === 2 ? "hidden" : ""}>
      <div class="row">
        ${input(t("resultTemplate.name"), 'maxlength="70"', name)}
        ${input(t("resultTemplate.base"), amount, base)}
        ${input(t("resultTemplate.fees"), amount, fees)}
      </div>
      <div class="totals" hidden>
        <span>${h(t("resultTemplate.total"))} <strong></strong></span>
        <span>${h(t("resultTemplate.each"))} <strong></strong></span>
      </div>
    </section>`).join("");
  return `<!doctype html>
<html lang="en" dir="auto"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(t("resultTemplate.title"))}</title>
<style>${style}</style>
</head><body><main>
<header><h1>${h(t("resultTemplate.title"))}</h1>
<div><button id="example">${h(t("resultTemplate.try"))}</button>
<button id="blank">${h(t("resultTemplate.reset"))}</button></div></header>
<noscript>${h(t("resultTemplate.noScript"))}</noscript>
<p>${h(t("resultTemplate.instructions"))}</p>
<b id="fiction" hidden>${h(t("resultTemplate.sample"))}</b>
<div class="trip">
  ${input(t("resultTemplate.start"), 'id="arrival" type="date"', "2030-01-04")}
  ${input(t("resultTemplate.end"), 'id="departure" type="date"', "2030-01-06")}
  ${input(t("resultTemplate.guests"), 'id="guests" type="number" inputmode="numeric" min="1" max="9999" step="1"', 4)}
  ${input(t("resultTemplate.currency"), 'id="currency" maxlength="3" pattern="[A-Za-z]{3}" placeholder="INR"', "INR")}
</div>
${rows}
<button id="third" data-remove="${h(t("resultTemplate.remove"))}">${h(t("resultTemplate.add"))}</button>
<output data-best="${h(t("resultTemplate.best"))}" data-tie="${h(t("resultTemplate.tie"))}"
 data-duplicate="${h(t("resultTemplate.duplicate"))}" data-invalid="${h(t("resultTemplate.invalid"))}">${h(t("resultTemplate.missing"))}</output>
<footer>${h(t("resultTemplate.offline"))}</footer>
</main><script>${script}</script></body></html>`;
}

const style = `
:root { color-scheme: light dark; font: 15px/1.45 system-ui,sans-serif; --line: color-mix(in srgb,CanvasText 22%,Canvas) }
* { box-sizing: border-box }
body { margin: 0; background: Canvas; color: CanvasText }
main { max-width: 760px; margin: auto; padding: clamp(12px,3vw,24px); font-variant-numeric: tabular-nums }
header,.totals { display:flex; align-items:center; flex-wrap:wrap; gap:8px; justify-content:space-between }
h1 { margin:0; font-size:20px; font-weight:600; letter-spacing:-.01em }
p,label,footer { font-size:13px }
footer { margin-block-start:12px }
button { cursor:pointer; border-radius:40px; border:1px solid var(--line); background:Canvas; color:CanvasText; padding:8px 12px; font:inherit; font-size:13px }
button:hover,button:active { background:var(--line) }
#example { background:CanvasText; color:Canvas }
.trip,.row { display:grid; gap:8px; grid-template-columns:1.4fr 1fr 1fr }
.trip { grid-template-columns:repeat(4,1fr); margin:8px 0 16px }
label { min-width:0 }
input { width:100%; min-width:0; display:block; margin-block-start:4px; border-radius:8px; border:1px solid color-mix(in srgb,CanvasText 50%,Canvas); padding:8px; font:inherit; font-size:16px; background:Canvas; color:CanvasText }
input:user-invalid { border-color:MarkText; outline:2px dotted CanvasText }
#currency { text-transform:uppercase }
section { padding:12px; border-radius:12px; border:1px solid var(--line); margin-block-end:8px }
.totals { margin-block-start:8px; font-size:13px }
output { display:block; margin-block-start:12px; font-weight:600; background:color-mix(in srgb,CanvasText 7%,Canvas); padding:12px; border-radius:12px; overflow-wrap:anywhere }
[hidden] { display:none }
@media(max-width:600px) {
  .trip,.row { grid-template-columns:repeat(2,minmax(0,1fr)) }
  .row label:first-child { grid-column:span 2 }
  button,input { min-height:44px }
}
`;

const script = `
const byId = id => document.getElementById(id);
const fields = [...document.querySelectorAll("input")];
const currencies = Intl.supportedValuesOf?.("currency");
const stays = [...document.querySelectorAll("section")];
const output = document.querySelector("output");
const missing = output.textContent;
const third = byId("third");
const add = third.textContent;
function toggleThird(show) {
  stays[2].hidden = !show;
  third.textContent = show ? third.dataset.remove : add;
}
function calculate() {
  const visible = fields.filter(field => !field.closest("[hidden]"));
  const guests = byId("guests").valueAsNumber;
  const currency = byId("currency").value.toUpperCase();
  const invalid = visible.some(field => (!field.validity.valid && !field.validity.valueMissing) || field.validity.badInput)
    || (currency && currencies && !currencies.includes(currency))
    || byId("departure").valueAsNumber <= byId("arrival").valueAsNumber;
  const prices = stays.filter(stay => !stay.hidden).map(stay => {
    const [name, base, fees] = stay.querySelectorAll("input");
    const totals = stay.querySelector(".totals");
    totals.hidden = true;
    return {name:name.value.trim(), base:base.valueAsNumber, fees:fees.valueAsNumber, totals};
  });
  if (invalid || visible.some(field => !field.value.trim())) {
    output.textContent = invalid ? output.dataset.invalid : missing;
    return;
  }
  if (new Set(prices.map(p => p.name.toLowerCase())).size !== prices.length) {
    output.textContent = output.dataset.duplicate;
    return;
  }
  const money = new Intl.NumberFormat(undefined, {style:"currency", currency});
  const scale = 10 ** money.resolvedOptions().maximumFractionDigits;
  const minor = amount => Math.round(amount * scale);
  const valid = amount => minor(amount) / scale === amount;
  if (prices.some(p => !valid(p.base) || !valid(p.fees) || p.base + p.fees <= 0)) {
    output.textContent = output.dataset.invalid;
    return;
  }
  for (const p of prices) {
    p.total = minor(p.base) + minor(p.fees);
    const [total, each] = p.totals.querySelectorAll("strong");
    total.textContent = money.format(p.total / scale);
    const low = Math.floor(p.total / guests);
    const extra = p.total % guests;
    each.textContent = extra ? extra + " × " + money.format((low + 1) / scale) + " · " +
      (guests - extra) + " × " + money.format(low / scale) : money.format(low / scale);
    p.totals.hidden = false;
  }
  const lowest = Math.min(...prices.map(p => p.total));
  const winners = prices.filter(p => p.total === lowest);
  output.textContent = [winners.length > 1 ? output.dataset.tie : output.dataset.best,
    ...winners.map(p => p.name), money.format(lowest / scale)].join(" · ");
}
third.onclick = () => { toggleThird(stays[2].hidden); calculate(); };
function start(sample) {
  fields.forEach(field => { field.value = sample ? field.dataset.example : ""; });
  byId("fiction").hidden = !sample;
  toggleThird(sample);
  calculate();
}
byId("example").onclick = () => start(true);
byId("blank").onclick = () => start(false);
document.addEventListener("input", calculate);
start(false);
`;
