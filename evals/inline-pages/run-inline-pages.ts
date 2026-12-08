// Does a real model check its own page before it shows it, and leave pages out where a chart card, a table or words do?
//
//   OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
//     node --experimental-strip-types evals/inline-pages/run-inline-pages.ts [--only funnel-diagram,lookup] [--off]
//
// Each case is one real model turn on your account: never in CI, closed unless OMB_EVAL_LIVE=1. --off runs the same cases
// with features.inlinePages off, to compare. Everything else is a temporary data folder.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLiveInstance } from "../live/run-live.ts";
import { spawnLiveServer } from "../live/live-server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

interface PageCase { id: string; page: boolean; text: string; why: string; /** A widget node the answer must hold instead, such as "Chart". */ widget?: string }
interface Row { id: string; page: boolean; shown: boolean; fit: boolean; checked: boolean; pass: boolean; calls: string[] }

/** Whether a widget tree holds a node of this type anywhere. */
function holds(node: unknown, type: string): boolean {
  if (Array.isArray(node)) return node.some((child) => holds(child, type));
  if (!node || typeof node !== "object") return false;
  return (node as { type?: unknown }).type === type || Object.values(node).some((value) => holds(value, type));
}

/** A use passes when the bot checked its page and then showed it in the reply; a near miss passes with no page, and
 * with the widget it names when it names one (a chart case passes on a chart, never on a table or words). */
export function scorePage(item: PageCase, calls: string[], inputs: string[], appRows: Array<{ fit?: boolean }>, widgets: unknown[] = []): Omit<Row, "id" | "page" | "calls"> {
  const shown = appRows.length > 0;
  const fit = appRows.some((app) => app.fit === true);
  const checked = inputs.some((input) => /"?check"?\s*[:=]\s*true/.test(input)) || calls.filter((name) => name === "show_html").length > appRows.length;
  return { shown, fit, checked, pass: item.page ? shown && checked : !shown && (!item.widget || holds(widgets, item.widget)) };
}

async function main(): Promise<void> {
  if (process.env.OMB_EVAL_LIVE !== "1") {
    console.log("inline pages eval: skipped (set OMB_EVAL_LIVE=1; each case is one real model turn)");
    return;
  }
  const argument = (name: string) => { const at = process.argv.indexOf(name); return at === -1 ? undefined : process.argv[at + 1]; };
  const only = argument("--only")?.split(",");
  const on = !process.argv.includes("--off");
  const cases = (JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8")) as PageCase[]).filter((item) => !only || only.includes(item.id));
  const instance = loadLiveInstance(process.env);
  const session = await spawnLiveServer(process.env, instance, []);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(session.url + path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const parsed = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(parsed)}`);
    return parsed;
  };
  const rows: Row[] = [];
  try {
    await call("PATCH", "/api/config", { features: { inlinePages: on } });
    const { bot } = await call("POST", "/api/bots", { name: "Helper", modelSelection: { instanceId: instance.instanceId, model: instance.model } });
    for (const item of cases) {
      const { task } = await call("POST", `/api/bots/${bot.id}/tasks`, { title: item.id, select: false });
      await call("POST", `/api/bots/${bot.id}/messages`, { text: item.text, threadId: task.threadId });
      const deadline = Date.now() + 240_000;
      let messages: any[] = [], done = false;
      while (Date.now() < deadline && !done) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        messages = (await call("GET", `/api/threads/${task.threadId}/messages`)).messages ?? [];
        const state = (await call("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id);
        done = !state?.busy && messages.some((message) => message.role === "bot" && message.kind !== "activity" && message.kind !== "user");
      }
      const activity = messages.filter((message) => message.kind === "activity" && message.tool?.name);
      const calls = activity.map((message) => String(message.tool.name));
      const inputs = activity.map((message) => String(message.tool.input ?? ""));
      const apps = messages.filter((message) => message.kind === "app" && message.app?.source === "html").map((message) => message.app);
      const widgets = messages.filter((message) => message.kind === "widget").map((message) => message.widget?.root);
      rows.push({ id: item.id, page: item.page, calls, ...scorePage(item, calls, inputs, apps, widgets) });
    }
  } finally {
    await session.close();
  }
  console.log(`inline pages ${on ? "on" : "off"}`);
  console.log("| case | should show a page | shown | in the reply | checked first | pass | tools |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of rows) {
    console.log(`| ${row.id} | ${row.page ? "yes" : "no"} | ${row.shown ? "yes" : "no"} | ${row.fit ? "yes" : "no"} | ${row.checked ? "yes" : "no"} | ${row.pass ? "PASS" : "FAIL"} | ${row.calls.join(", ")} |`);
  }
  console.log(`${rows.filter((row) => row.pass).length}/${rows.length} passed`);
}

await main();
