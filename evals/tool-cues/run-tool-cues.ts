// Does a real model reach for a tool unasked when the request fits it, and leave it alone when it does not? Ordinary
// requests that never name the tool or the form, one thread each on one bot, with a Finance teammate to hand work to. A
// show_html request passes only when the page ran in the chat and no zip or HTML file was sent. A turn still running at
// its deadline fails, and the run stops there so the next case never shares the bot with it. A case with `says` passes
// only when the reply also matches it.
//
//   OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
//     node --experimental-strip-types evals/tool-cues/run-tool-cues.ts [--only signups-trend,one-number] [--thrice signups-trend] [--out report.json]
//
// Each case is one real model turn on your account: never in CI, closed unless OMB_EVAL_LIVE=1. --thrice runs the named
// cases three times each; OMB_EVAL_EFFORT sets the bot's effort. Everything else is a temporary data folder.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLiveInstance } from "../live/run-live.ts";
import { spawnLiveServer } from "../live/live-server.ts";
import { bareToolName } from "../tool-choice/score.ts";
import { scoreCue, type CueCase, type CueScore } from "./score.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

interface Row { id: string; cue: string; use: boolean; score: CueScore; calls: string[]; files: string[]; keeps: string; seconds: number; costUsd: number; reply: string }

async function main(): Promise<void> {
  if (process.env.OMB_EVAL_LIVE !== "1") {
    console.log("tool cues eval: skipped (set OMB_EVAL_LIVE=1; each case is one real model turn)");
    return;
  }
  const argument = (name: string) => { const at = process.argv.indexOf(name); return at === -1 ? undefined : process.argv[at + 1]; };
  const only = argument("--only")?.split(",");
  const thrice = argument("--thrice")?.split(",") ?? [];
  const cases = (JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8")) as CueCase[])
    .filter((item) => !only || only.includes(item.id))
    .flatMap((item) => thrice.includes(item.id) ? [item, { ...item, id: `${item.id}#2` }, { ...item, id: `${item.id}#3` }] : [item]);
  const instance = loadLiveInstance(process.env);
  const session = await spawnLiveServer(process.env, instance, []);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(session.url + path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const parsed = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(parsed)}`);
    return parsed;
  };
  const day = new Date().toISOString().slice(0, 10);
  const spent = async () => {
    const usage = await call("GET", `/api/usage?from=${day}&to=${day}`);
    return Number((usage.total ?? usage.totals ?? {}).costUsd ?? 0);
  };
  const modelSelection = { instanceId: instance.instanceId, model: instance.model, ...(process.env.OMB_EVAL_EFFORT ? { effort: process.env.OMB_EVAL_EFFORT } : {}) };
  const transcript = async (threadId: string) => {
    let page = await call("GET", `/api/threads/${threadId}/messages`);
    const all: any[] = [...(page.messages ?? [])];
    while (page.hasMore && all.length) {
      page = await call("GET", `/api/threads/${threadId}/messages?before=${encodeURIComponent(all[0].id)}`);
      all.unshift(...(page.messages ?? []));
    }
    return all;
  };
  const rows: Row[] = [];
  try {
    const { bot } = await call("POST", "/api/bots", { name: "Helper", modelSelection });
    await call("POST", "/api/bots", { name: "Finance", modelSelection });
    for (const item of cases) {
      const before = await spent();
      const { task } = await call("POST", `/api/bots/${bot.id}/tasks`, { title: item.id, select: false });
      const started = Date.now();
      await call("POST", `/api/bots/${bot.id}/messages`, { text: item.text, threadId: task.threadId });
      const deadline = Date.now() + 420_000;
      let messages: any[] = [], done = false;
      while (Date.now() < deadline && !done) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const state = (await call("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id);
        messages = await transcript(task.threadId);
        done = !state?.busy && messages.some((message) => message.role === "bot" && (message.kind === "text" || message.kind === "widget") && (message.text ?? "").trim());
      }
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      const activity = messages.filter((message) => message.kind === "activity" && message.tool?.name);
      const calls = activity.map((message) => String(message.tool.name));
      const failed = activity.filter((message) => message.tool.ok === false).map((message) => String(message.tool.name));
      const reply = messages.filter((message) => message.role === "bot" && message.kind === "text").map((message) => String(message.text ?? "")).join("\n");
      const files = messages.flatMap((message) => message.attachments ?? []).map((file: any) => String(file.name ?? file.path ?? ""));
      const pages = messages.filter((message) => message.kind === "activity" && bareToolName(String(message.tool?.name ?? "")) === "show_html").map((message) => String(message.tool.input ?? "")).join("\n");
      const keeps = /mausbot\.state/.test(pages) ? "state" : /localStorage/.test(pages) ? "localStorage" : "";
      rows.push({ id: item.id, cue: item.cue, use: item.use, score: scoreCue(item, { calls, failed, reply, files, finished: done }), calls, files, keeps, seconds, costUsd: Number((await spent() - before).toFixed(4)), reply });
      if (!done) {
        console.log(`${item.id}: still running after 7 minutes; the cases after it did not run.`);
        break;
      }
    }
  } finally {
    await session.close();
  }
  console.log("| case | tool | should use | used | table in words | file sent | keeps with | tool calls | seconds | pass | $ |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    console.log(`| ${row.id} | ${row.cue || "none"} | ${row.use ? "yes" : "no"} | ${row.score.used ? "yes" : "no"} | ${row.score.table ? "yes" : "no"} | ${row.files.join(" ") || "none"} | ${row.keeps || "none"} | ${row.calls.length} | ${row.seconds} | ${row.score.pass ? "pass" : row.score.finished ? "MISS" : "TIMEOUT"} | ${row.costUsd} |`);
  }
  const firsts = rows.filter((row) => !row.id.includes("#"));
  const count = (pick: (row: Row) => boolean) => `${firsts.filter((row) => pick(row) && row.score.pass).length}/${firsts.filter(pick).length}`;
  const asked = firsts.filter((row) => row.use);
  const middle = (values: number[]) => values.length ? [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] : 0;
  console.log(`requests: tool calls median ${middle(asked.map((row) => row.calls.length))}, highest ${Math.max(0, ...asked.map((row) => row.calls.length))}; seconds median ${middle(asked.map((row) => row.seconds))}, highest ${Math.max(0, ...asked.map((row) => row.seconds))}`);
  console.log(`requests ${count((row) => row.use)}, near-misses ${count((row) => !row.use)}, $${rows.reduce((sum, row) => sum + row.costUsd, 0).toFixed(4)}`);
  const out = argument("--out");
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ rows }, null, 1));
  }
}

await main();
