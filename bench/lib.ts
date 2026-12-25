import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { verificationServerArgs, verificationServerEnvironment } from "/home/user/main/scripts/control-omb.ts";
import { launchChrome, type Page, type Chrome } from "/home/user/main/scripts/testing/bench-desktop-page.ts";
import { removeTempDir, waitForExit } from "/home/user/main/server/testing/cleanup.ts";
import { freePortBlock } from "/home/user/main/server/testing/ports.ts";
export const ROOT = "/home/user/main", HERE = "/home/user/bench";
export const CHROME = "/usr/bin/google-chrome";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const env0 = () => { const e: NodeJS.ProcessEnv = {}; for (const k of ["LANG", "LC_ALL", "TZ"]) if (process.env[k]) e[k] = process.env[k]; return e; };
export const storage = (advanced: boolean) => ({ "omb-analytics-opt-out": "1", "omb-email-gate": "skipped", "omb-simple-mode-prompt": "1", "grok-move-2026-11": "1", "teams-2026-11b": "1", "modelgo-offer-2026-11": "1", "whats-new-2026-11b": "1", "whats-new-2026-11c": "1", "whats-new-2026-12": "1", "modelgo-offer-2026-12": "1", "adplug-offer-2026-12": "1", "omb-advanced-mode": advanced ? "1" : "0" });
const PART = (i: number) => `## Part ${i}\n\nThis section walks through **step ${i}** of the plan with enough words to wrap a few lines in the chat, a [link](https://example.com/${i}) and \`inline code\`.\n\n- one point\n- another point with more detail\n- a third point`;
export const reply = (parts: number) => Array.from({ length: parts }, (_, i) => PART(i + 1)).join("\n\n");
export interface Seeded { bigBotId: string; bigThreadId: string; bigLastMessageId: string; otherBotId: string; bots: number; threads: number; bigMessages: number; botIds: string[]; botThreads: string[] }
export async function fixture(size: { bots: number; threads: number; messages: number; rooms?: number; own?: number }, opts: { dist: string; parts?: number; cadence?: string }) {
  const dataDir = mkdtempSync("/tmp/openmausbot-bench-rend-");
  mkdirSync(join(dataDir, "tmp"));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ features: { smartSetupChoices: false }, language: "en", instances: { claude: { driver: "claudeAgent", displayName: "Bench fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } } } }));
  const out = execFileSync(process.execPath, ["--experimental-strip-types", join(HERE, "seed.ts"), ...[size.bots, size.threads, size.messages, size.rooms ?? 0, size.own ?? 0].map(String)], { cwd: ROOT, encoding: "utf8", env: { ...env0(), PATH: dirname(process.execPath), HOME: dataDir, OMB_DATA_DIR: dataDir, TMPDIR: join(dataDir, "tmp") }, maxBuffer: 1 << 26 });
  const seeded = JSON.parse(out.trim().split("\n").at(-1)!) as Seeded;
  const port = await freePortBlock([0, 1]);
  const env = verificationServerEnvironment({ ...env0(), FAKE_CLAUDE_REPLIES: JSON.stringify(Array(30).fill(reply(opts.parts ?? 14))), FAKE_CLAUDE_STREAM_CADENCE: opts.cadence ?? "6:10" }, dataDir, port);
  env.OMB_STATIC_DIR = opts.dist;
  const log = openSync(join(HERE, "server.log"), "a");
  const child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) { try { if ((await fetch(url + "/api/health")).ok) break; } catch {} if (i > 2400 || child.exitCode !== null) throw new Error("server"); await sleep(50); }
  const api = async (method: string, path: string, body?: unknown) => { const r = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); const t = await r.text(); let j: any = null; try { j = JSON.parse(t); } catch {} return { status: r.status, bytes: t.length, body: j }; };
  await api("POST", `/api/bots/${seeded.bigBotId}/tasks/${seeded.bigThreadId}?messages=0`);
  return { url, dataDir, api, seeded, pid: child.pid!, async close() { await waitForExit(child, { signal: "SIGTERM" }); await removeTempDir(dataDir); } };
}
export type Fx = Awaited<ReturnType<typeof fixture>>;
const STORE = `(() => { if (window.__st) return true; const root = document.getElementById("root"); const key = Object.keys(root).find((k) => k.startsWith("__reactContainer$")); const stack = [root[key]]; while (stack.length) { const f = stack.pop(); if (!f) continue; const v = f.memoizedProps && f.memoizedProps.value; if (v && typeof v === "object" && v.getState && v.subscribe && v.dispatch) { window.__st = v; return true; } stack.push(f.sibling, f.child); } return false; })()`;
export async function open(chrome: Chrome, fx: Fx, o: { advanced?: boolean; width?: number; height?: number; cpu?: number } = {}) {
  const page = await chrome.newPage({ storage: storage(o.advanced ?? false) }, o.width ?? 1440, o.height ?? 900);
  if (o.cpu) await page.send("Emulation.setCPUThrottlingRate", { rate: o.cpu });
  const t = performance.now();
  await page.send("Page.navigate", { url: fx.url });
  if (!await page.waitFor(`document.querySelector('[data-mid="${fx.seeded.bigLastMessageId}"]')`, 1_000)) log("big conversation did not show");
  const shownMs = Math.round(performance.now() - t);
  await sleep(2500);
  if (!await page.evaluate(STORE)) throw new Error("no store");
  return { page, shownMs };
}
export const log = (s: string) => process.stderr.write(s + "\n");
const KEYS = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount"];
export async function measure<T>(page: Page, run: () => Promise<T>, settle = 600, keep = 10) {
  await page.evaluate("window.__bench.reset()");
  const a = await page.metrics();
  const t = performance.now();
  const value = await run();
  await sleep(settle);
  const wall = performance.now() - t;
  const b = await page.metrics();
  const s = await page.evaluate<any>(`(() => { const b = window.__bench; const top = (o) => Object.fromEntries(Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, ${keep})); return { commits: b.commits, probeMs: Math.round(b.probeMs), renderMs: Math.round(b.commitMs), rendered: b.renderedTotal, maxRendered: b.maxRendered, renders: top(b.renders), mounts: Object.values(b.mounts).reduce((x, y) => x + y, 0), topMounts: top(b.mounts), selfMs: Object.fromEntries(Object.entries(top(b.selfMs)).map(([k, v]) => [k, Math.round(v)])), why: Object.fromEntries(Object.keys(top(b.renders)).map((k) => [k, b.why[k]])), sse: b.sse.frames, kinds: Object.fromEntries(Object.entries(b.sse.kinds).map(([k, v]) => [k, v.n])), longTasks: b.longTasks.length, longestTask: Math.max(0, ...b.longTasks.map((x) => x[1])), longTaskMs: b.longTasks.reduce((x, y) => x + y[1], 0), dom: document.getElementsByTagName("*").length }; })()`);
  const d: any = {}; for (const k of KEYS) d[k] = k.endsWith("Duration") ? Math.round((b[k]! - a[k]!) * 1000) : b[k]! - a[k]!;
  return { value, wall: Math.round(wall), mainMs: Math.max(0, d.TaskDuration - s.probeMs), ...d, ...s };
}
/** Stops the commit walk so timing runs carry no probe cost. */
export const quiet = (page: Page) => page.evaluate("window.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot = () => { window.__bench.commits += 1; }");
export async function profile(page: Page, run: () => Promise<unknown>, top = 25) {
  await page.send("Profiler.enable"); await page.send("Profiler.setSamplingInterval", { interval: 500 }); await page.send("Profiler.start");
  await run();
  const { profile } = await page.send("Profiler.stop") as any;
  const byId = new Map(profile.nodes.map((n: any) => [n.id, n])); const self = new Map<number, number>();
  profile.samples.forEach((id: number, i: number) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
  const parent = new Map<number, number>(); for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const nm = (n: any) => `${n.callFrame.functionName || "(anon)"}:${n.callFrame.url.split("/").pop()?.replace(/-[\w-]{8}\.js/, "")}:${n.callFrame.lineNumber}`;
  const selfBy = new Map<string, number>(), totalBy = new Map<string, number>();
  for (const [id, us] of self) { const n: any = byId.get(id); const k = nm(n); selfBy.set(k, (selfBy.get(k) ?? 0) + us); const seen = new Set<string>(); for (let p: number | undefined = id; p !== undefined; p = parent.get(p)) { const pk = nm(byId.get(p)); if (!seen.has(pk)) { seen.add(pk); totalBy.set(pk, (totalBy.get(pk) ?? 0) + us); } } }
  const fmt = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => `${(v / 1000).toFixed(1)}ms ${k}`);
  return { self: fmt(selfBy), total: fmt(totalBy) };
}
export const send = (fx: Fx, botId: string, text = "Write the long report, please.") => fx.api("POST", `/api/bots/${botId}/messages`, { text });
export { launchChrome };
/** Records a DevTools trace while `run` runs; returns its events. */
export async function trace(page: Page, run: () => Promise<unknown>, extra: string[] = []) {
  const cdp = (page as any).cdp; const sid = page.sessionId; const events: any[] = [];
  let done: () => void; const finished = new Promise<void>((r) => { done = r; });
  cdp.on("Tracing.dataCollected", (p: any, s: string) => { if (s === sid) for (const e of p.value) events.push(e); });
  cdp.on("Tracing.tracingComplete", (_: any, s: string) => { if (s === sid) done(); });
  await page.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "blink.user_timing", ...extra], excludedCategories: ["*"], recordMode: "recordAsMuchAsPossible" } });
  await run();
  await page.send("Tracing.end"); await finished;
  return events;
}
