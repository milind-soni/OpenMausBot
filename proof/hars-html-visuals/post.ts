// Opens a turn on the fixture's first bot, then calls the internal card route with that turn's token: the same HTTP call
// the agents tool makes for show_html and show_html check. A script chose every page, not a model.
// node --experimental-strip-types proof/hars-html-visuals/post.ts <fixture url> <data dir> <ids out>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BAR_CHART, BROKEN, DIAGRAM, OLD_STYLE_CHART, TABLE_WITH_NOTE } from "./pages.ts";

const [url, dataDir, idsOut] = process.argv.slice(2) as [string, string, string];
const OUT = new URL("final/", import.meta.url);
const api = async (method: string, path: string, body?: unknown, token?: string, allow = false) => {
  const response = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = await response.json() as any;
  if (!response.ok && !allow) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(parsed)}`);
  return { status: response.status, ...parsed };
};

const bots = (await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; name: string; threadId: string }>;
const bot = bots[0]!;
await api("PATCH", "/api/config", { features: { inlinePages: false } });
await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Draw me a chart of our signups, January to June: 120, 135, 160, 150, 190, 230.", sendId: "html-visuals-proof-0001" });
let token = "";
for (let i = 0; i < 60 && !token; i += 1) {
  await delay(500);
  try { token = JSON.parse(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN; } catch { /* not written yet */ }
}
if (!token) throw new Error("no open turn");
const card = (body: unknown, allow = false) => api("POST", "/api/internal/options-card", body, token, allow);
const ids: Record<string, string> = { bot: bot.id, thread: bot.threadId };

ids.before = (await card({ tool: "show_html", title: "Monthly signups", html: OLD_STYLE_CHART })).messageId;
ids.offCheck = JSON.stringify(await card({ tool: "show_html", check: true, html: BAR_CHART }, true));
await api("PATCH", "/api/config", { features: { inlinePages: true } });

const checked = await card({ tool: "show_html", check: true, title: "Signups", html: BAR_CHART });
writeFileSync(new URL("06-check-picture-dark-728.png", OUT), Buffer.from(checked.check.png, "base64"));
const phone = await card({ tool: "show_html", check: true, title: "Signups", html: BAR_CHART, width: 390, appearance: "light" });
writeFileSync(new URL("06-check-picture-light-390.png", OUT), Buffer.from(phone.check.png, "base64"));
const broken = await card({ tool: "show_html", check: true, title: "Signups", html: BROKEN });
const looping = await card({ tool: "show_html", check: true, title: "Loop", html: "<style>html,body{height:100%}.box{height:calc(100% + 40px)}</style><div class=box>grows</div>" });
const vh = await card({ tool: "show_html", title: "Tall", html: "<div style=\"min-height:100vh\">Hi</div>" }, true);
const strip = (result: any) => result.check ? { ...result, check: { ...result.check, png: `<${result.check.png.length} base64 chars>` } } : result;
writeFileSync(new URL("06-check-results.json", OUT), `${JSON.stringify({ switchOff: JSON.parse(ids.offCheck), chart: strip(checked), phone: strip(phone), scriptError: strip(broken), looping: strip(looping), viewportHeightOnShow: vh }, null, 2)}\n`);
delete ids.offCheck;

ids.chart = (await card({ tool: "show_html", title: "Signups, January to June", html: BAR_CHART, height: Math.min(720, checked.check.contentHeight) })).messageId;
ids.diagram = (await card({ tool: "show_html", title: "Signup funnel", html: DIAGRAM })).messageId;
ids.table = (await card({ tool: "show_html", title: "Offices", html: TABLE_WITH_NOTE })).messageId;
writeFileSync(idsOut, `${JSON.stringify(ids, null, 2)}\n`);
console.log(JSON.stringify(ids));
