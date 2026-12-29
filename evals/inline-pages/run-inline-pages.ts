// Does a real model check its own page before it shows it, and leave pages out where a chart card, a table or words do?
//
//   OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
//     node --experimental-strip-types evals/inline-pages/run-inline-pages.ts [--only funnel-diagram,lookup] [--off]
//
// Each case is one real model turn on your account: never in CI, closed unless OMB_EVAL_LIVE=1. --off runs the same cases
// with features.inlinePages off, to compare. A turn still running at its deadline fails, and the run stops there so the
// next case never shares the bot with it. Everything else is a temporary data folder.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLiveInstance } from "../live/run-live.ts";
import { spawnLiveServer } from "../live/live-server.ts";
import { scorePage, type PageCase, type PageScore, type ToolStep } from "./score.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

interface Row { id: string; page: boolean; score: PageScore; calls: string[] }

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
        const state = (await call("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id);
        messages = (await call("GET", `/api/threads/${task.threadId}/messages`)).messages ?? [];
        done = !state?.busy && messages.some((message) => message.role === "bot" && message.kind !== "activity" && message.kind !== "user");
      }
      const steps: ToolStep[] = messages.filter((message) => message.kind === "activity" && message.tool?.name).map((message) => message.tool);
      const pages = messages.filter((message) => message.kind === "app" && message.app?.source === "html").map((message) => message.app);
      const widgets = messages.filter((message) => message.kind === "widget").map((message) => message.widget?.root);
      rows.push({ id: item.id, page: item.page, calls: steps.map((step) => step.name), score: scorePage(item, { finished: done, steps, pages, widgets }) });
      if (!done) {
        console.log(`${item.id}: still running after 4 minutes; the cases after it did not run.`);
        break;
      }
    }
  } finally {
    await session.close();
  }
  console.log(`inline pages ${on ? "on" : "off"}`);
  console.log("| case | should show a page | shown | in the reply | checked first | pass | tools |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const { shown, fit, checked, pass } = row.score;
    console.log(`| ${row.id} | ${row.page ? "yes" : "no"} | ${shown ? "yes" : "no"} | ${fit ? "yes" : "no"} | ${checked ? "yes" : "no"} | ${pass ? "PASS" : "FAIL"} | ${row.calls.join(", ")} |`);
  }
  console.log(`${rows.filter((row) => row.score.pass).length}/${rows.length} passed`);
}

await main();
