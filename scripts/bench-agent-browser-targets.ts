import type { BrowserTiming } from "../server/browser-runtime.ts";
import { documentHead } from "../server/browser/cdp/testing/target-cases.ts";
import { startAgentBrowserFixture, textOf } from "./testing/agent-browser-fixture.ts";
import { agentTargetCases, button, replacement, type AgentCase } from "./testing/agent-target-cases.ts";

console.info = console.error;
const rounds = Number(process.argv[2] ?? 3);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) throw new Error("Pass a round count from 1 to 100.");
const suite = process.argv[3] ?? "all";
if (suite !== "targets" && suite !== "controls" && suite !== "mutations" && suite !== "records" && suite !== "all") throw new Error("Choose targets, controls, mutations, records or all.");
const scenarios = agentTargetCases[suite];
if (new Set(scenarios.map(scenario => scenario.name)).size !== scenarios.length) throw new Error("Duplicate case name.");

const invoiceRef = /^\s*- (?:button|link|disclosuretriangle|summary) "Open invoice\s*"[^\n]*?ref=(e\d+)/imu;
const child = documentHead + `<script>
  addEventListener("message", e => {
    if (e.source === parent && e.data === "read") parent.postMessage({events:document.documentElement.dataset.events||""}, "*");
  });
</script>`;
const readEvents = `Promise.all([...document.querySelectorAll("iframe")].map(frame => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("Missing frame log")), 2000);
  function read(e) {
    if (e.source !== frame.contentWindow) return;
    clearTimeout(timer);
    removeEventListener("message", read);
    resolve(e.data.events);
  }
  addEventListener("message", read);
  frame.contentWindow.postMessage("read", "*");
}))).then(events => (document.documentElement.dataset.events || "") + events.join(""))`;
const refusal = /multiple elements match|strict mode violation|cannot be clicked safely|not visible|not found|disabled|covered|stale|element is (?:gone|still moving)|target (?:is moving|changed)|action changed|not interactable|outside the viewport/iu;

const timings: BrowserTiming[] = [];
const fixture = await startAgentBrowserFixture(timing => timings.push(timing));
const { fx, call, resetMouse } = fixture;

async function exercise(scenario: AgentCase, index: number) {
  await resetMouse();
  let html = scenario.html;
  if (scenario.frame) {
    const url = scenario.frame === "cross" ? fx.crossSiteUrl("/invoice") : fx.url("/invoice");
    html = html.replace("<iframe", `<iframe src="${url}"`);
  }
  const url = fx.page(`/case-${index}`, documentHead + html);
  const start = performance.now();
  const page = await call("agent_browser_open", { url });
  const openMs = performance.now() - start;
  if (page.isError) throw new Error(textOf(page));
  const tree = textOf(page);
  const ref = scenario.lastRef ? [...tree.matchAll(new RegExp(invoiceRef.source, "gimu"))].at(-1)?.[1] : (scenario.pattern ?? invoiceRef).exec(tree)?.[1];
  const selector = scenario.selector ?? (ref ? (scenario.ariaRef ? "aria-ref=" : scenario.bare ? "" : "@") + ref : null);
  if (scenario.afterSnapshot) {
    const change = await call("agent_browser_eval", { script: scenario.afterSnapshot });
    if (change.isError) throw new Error(textOf(change));
  }
  const before = timings.length;
  const act = performance.now();
  const result = scenario.script ? await call("agent_browser_script", { script: scenario.script, view: false })
    : selector ? await call(scenario.hover ? "agent_browser_hover" : "agent_browser_click", { selector }) : null;
  const actionMs = performance.now() - act;
  const timing = timings.length > before ? timings.at(-1) : undefined;
  const read = await call("agent_browser_eval", { script: readEvents });
  if (read.isError) throw new Error(textOf(read));
  const log: unknown = JSON.parse(textOf(read));
  if (typeof log !== "string") throw new Error("The event log is missing.");
  const events = log.trim().split(" ").filter(event => scenario.hover ? event.startsWith("pointerover:") : event && !event.startsWith("pointerover:"));
  const error = !result ? "missing-ref" : result.isError ? textOf(result).slice(0, 250) : null;
  const expected = scenario.refuse ? "refuse" : "target";
  const success = scenario.hover ? "pointerover:target" : "aim:target pointerdown:target click:target" + (scenario.label ? " click:target" : "");
  const passed = scenario.refuse ? !!error && refusal.test(error) && !events.length : error === null && events.join(" ") === success;
  const wrong = events.some(event => !event.endsWith(":target"));
  return { name: scenario.name, expected, passed, wrong, events, error, openMs, actionMs, engineMs: timing?.engineMs,
    stepsMs: timing?.stepsMs, observeMs: timing?.observeMs, treeBytes: Buffer.byteLength(tree) };
}

try {
  fx.page("/invoice", child + button);
  fx.page("/other", child + replacement);
  fx.page("/blank", child);
  await fixture.router.agentRpc(fixture.session, fixture.spec, "tools/list", {});
  await call("agent_browser_open", { url: fx.page("/warm", documentHead + button) });
  await exercise(agentTargetCases.targets[0]!, -1);
  const samples = [];
  for (let round = 0; round < rounds; round++) {
    for (const scenario of round % 2 ? [...scenarios].reverse() : scenarios) {
      samples.push({ round, ...await exercise(scenario, samples.length) });
    }
  }
  const passed = samples.filter(sample => sample.passed).length;
  const wrong = samples.filter(sample => sample.wrong).length;
  console.log(JSON.stringify({ os: process.platform, arch: process.arch, node: process.version, suite, rounds, passed, wrong, total: samples.length, samples }, null, 2));
  if (passed !== samples.length) process.exitCode = 1;
} finally {
  await fixture.close();
}
