// Temporary (experiment branch only). Usage: node run.ts <engine> <suite,suite>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Bot, buildHelper, engine, note, out, ports, processes, resume, scenario, shared, site, suspend, text } from "./kit.ts";

const plan = JSON.parse(readFileSync(new URL("./plan.json", import.meta.url), "utf8")) as { engine: string; suites: string[] };
const name = process.argv[2] ?? plan.engine;
const suites = (process.argv[3]?.split(",") ?? plan.suites);
note("setup", "plan", { engine: name, suites, node: process.version });

const enginePath = await engine(name);
await buildHelper();
const on = await shared(enginePath);
const pages = await site();

const SUITES: Record<string, () => Promise<void>> = {
  /** How long a first open takes, three times in a row, each a fresh browser. */
  async cold() {
    for (let i = 1; i <= 3; i++) {
      await scenario(`cold${i}`, 100_000, async () => {
        const bot = new Bot(`cold${i}`, on);
        await bot.prepare();
        await bot.call("open", { url: `${pages.url}/` });
        await bot.call("get_url");
        await bot.record("running");
        await bot.end();
        await bot.survey("after close");
      });
    }
    await scenario("cmd", 100_000, async () => {
      const other = await shared(enginePath, { buildLauncher: async () => { throw new Error("no compiler here"); } });
      const bot = new Bot("cmd", other);
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/` });
      await bot.record("running through the .cmd launcher");
      await bot.end();
      await bot.survey("after close");
      await other.close();
    });
  },

  /** What stops the daemon by itself: pages that make it write to its own error stream. */
  async deaths() {
    const each = (kind: string, path: string, work: (bot: Bot) => Promise<void>) => scenario(kind, 200_000, async () => {
      const bot = new Bot(kind, on);
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}${path}` });
      await bot.record("running");
      await work(bot);
      await bot.survey("after the page");
      await bot.call("get_url", {}, "next call");
      await bot.call("snapshot", { compact: true }, "second call");
      await bot.survey("after two calls");
      await bot.end();
    });
    await Promise.all([
      each("alert", "/alert", async (bot) => {
        await bot.call("click", { selector: "#go" });
        await bot.call("get_text", { selector: "#result" });
      }),
      each("busy", "/", async (bot) => {
        await bot.call("open", { url: `${pages.url}/busy?count=3000` }, "open busy page");
        await bot.call("wait_for_text", { text: "fetched 3000", waitTimeoutMs: 20_000 });
        await sleep(3_000);
      }),
      each("frames", "/", async (bot) => {
        await bot.call("open", { url: `${pages.url}/frames?count=150` }, "open frames page");
        await bot.call("wait_for_text", { text: "frames 150", waitTimeoutMs: 20_000 });
        await sleep(3_000);
      }),
    ]);
  },

  /** The daemon is gone: do the ports stay held, what does the next call say, and does the server get the browser back? */
  async killed() {
    const start = async (kind: string) => {
      const bot = new Bot(kind, on);
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/` });
      await bot.record("running");
      return bot;
    };
    await Promise.all([
      scenario("hardkill", 280_000, async () => {
        const bot = await start("hardkill");
        note("hardkill", "kill", { said: await text("taskkill", ["/PID", String(bot.daemon), "/F"]) });
        await sleep(1_000);
        await bot.survey("daemon killed, Chrome left alone");
        await bot.call("get_url", {}, "first call after the kill");
        await bot.call("snapshot", { compact: true }, "second call after the kill");
        await bot.call("restart_browser");
        await bot.survey("after restart_browser");
        await bot.call("open", { url: `${pages.url}/` }, "open after restart_browser");
        await bot.record("after reopening");
        await bot.survey("everything of this browser");
        await bot.end();
      }),
      scenario("nextturn", 280_000, async () => {
        const bot = await start("nextturn");
        await text("taskkill", ["/PID", String(bot.daemon), "/F"]);
        await sleep(1_000);
        // A new turn prepares the session again and starts over with a new client.
        await bot.runtime.closeAll();
        bot.runtime = bot.newRuntime();
        await bot.prepare();
        await bot.call("open", { url: `${pages.url}/` }, "open in the next turn");
        await bot.survey("after the next turn's open");
        await bot.end();
      }),
      scenario("treekill", 280_000, async () => {
        const bot = await start("treekill");
        const clients = (await processes()).filter((entry) => /^agent-browser/i.test(entry.name) && entry.line.includes(" mcp "));
        const parents = new Set(clients.map((entry) => entry.pid));
        note("treekill", "clients", { clients: clients.map((entry) => `${entry.pid}<${entry.ppid}`), daemonParent: bot.tree[0]?.ppid, daemonUnderClient: parents.has(bot.tree[0]?.ppid ?? 0) });
        await bot.runtime.closeAll();
        await sleep(1_000);
        await bot.survey("the bot's client stopped, its process tree with it");
        bot.runtime = bot.newRuntime();
        await bot.call("get_url", {}, "next call");
        await bot.end();
        await bot.survey("after close");
      }),
    ]);
  },

  /** Calls that outlast the client's own wait for an answer. */
  async slow() {
    const start = async (kind: string, path = "/") => {
      const bot = new Bot(kind, on);
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}${path}` });
      await bot.record("running");
      return bot;
    };
    const after = async (bot: Bot) => {
      await bot.call("get_url", {}, "next call");
      await bot.call("get_url", {}, "call after that");
      await bot.survey("afterwards");
      await bot.end();
    };
    await Promise.all([
      scenario("honestwait", 260_000, async () => {
        const bot = await start("honestwait");
        await bot.call("wait_for_selector", { selector: "#never", waitTimeoutMs: 45_000 }, "wait 45 s for something that never comes");
        await after(bot);
      }),
      scenario("slowpage", 260_000, async () => {
        const bot = await start("slowpage");
        await bot.call("open", { url: `${pages.url}/slow?ms=40000` }, "open a page that answers after 40 s");
        await after(bot);
      }),
      scenario("blocked", 260_000, async () => {
        const bot = await start("blocked");
        await bot.call("open", { url: `${pages.url}/blocked?ms=40000` }, "open a page that then blocks for 40 s");
        await sleep(2_000);
        await bot.call("wait_for_text", { text: "free again", waitTimeoutMs: 15_000 });
        await after(bot);
      }),
      scenario("panel", 260_000, async () => {
        const bot = await start("panel");
        const long = bot.call("wait_for_selector", { selector: "#never", waitTimeoutMs: 40_000 }, "the bot waits 40 s");
        await sleep(2_000);
        await bot.cli(["stream", "status"], "stream status, as the browser panel asks, while the bot waits");
        await bot.cli(["get", "url"], "get url from a second client while the bot waits");
        await long;
        await after(bot);
      }),
    ]);
  },

  /** A minute without CPU, as a laptop that slept. */
  async suspended() {
    const start = async (kind: string) => {
      const bot = new Bot(kind, on);
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/` });
      await bot.call("eval", { script: "window.mark = 'same page'; window.mark" });
      await bot.record("running");
      return bot;
    };
    const after = async (bot: Bot) => {
      await bot.call("eval", { script: "[location.href, window.mark].join(' ')" }, "first call after it woke");
      await bot.call("eval", { script: "[location.href, window.mark].join(' ')" }, "second call after it woke");
      await bot.survey("afterwards");
      await bot.end();
    };
    await Promise.all([
      scenario("asleep", 240_000, async () => {
        const bot = await start("asleep");
        const pids = bot.tree.map((entry) => entry.pid);
        note("asleep", "suspend daemon and Chrome", { pids, said: await suspend(pids) });
        await sleep(60_000);
        note("asleep", "resume", { said: await resume(pids) });
        await after(bot);
      }),
      scenario("stalled", 240_000, async () => {
        const bot = await start("stalled");
        note("stalled", "suspend the daemon only", { said: await suspend([bot.daemon]) });
        await sleep(5_000);
        const during = bot.call("get_url", {}, "call made while the daemon is suspended");
        await sleep(55_000);
        note("stalled", "resume", { said: await resume([bot.daemon]) });
        await during;
        await after(bot);
      }),
      scenario("midwait", 240_000, async () => {
        const bot = await start("midwait");
        const pids = bot.tree.map((entry) => entry.pid);
        const waiting = bot.call("wait_for_selector", { selector: "#never", waitTimeoutMs: 15_000 }, "wait 15 s, asleep from second 4");
        await sleep(4_000);
        note("midwait", "suspend daemon and Chrome", { said: await suspend(pids) });
        await sleep(60_000);
        note("midwait", "resume", { said: await resume(pids) });
        await waiting;
        await after(bot);
      }),
    ]);
  },

  /** Sign-ins of a kept profile across a graceful restart, an early kill and a late kill. */
  async signins() {
    const start = async (kind: string) => {
      const bot = new Bot(kind, on, { persistent: true });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/signin` });
      await bot.record("running");
      return bot;
    };
    const look = async (bot: Bot) => {
      await bot.call("open", { url: `${pages.url}/who` }, "open after the restart");
      const cookie = await bot.call("get_text", { selector: "#who" });
      const storage = await bot.call("get_text", { selector: "#result" });
      note(bot.name, "sign-in", { cookie: cookie.text.includes("login=kept"), storage: storage.text.includes("storage:kept") });
      await bot.survey("afterwards");
      await bot.end();
    };
    const killed = async (kind: string, waitMs: number) => {
      const bot = await start(kind);
      await sleep(waitMs);
      await text("taskkill", ["/PID", String(bot.daemon), "/F"]);
      await sleep(1_000);
      await bot.survey("daemon killed");
      await bot.runtime.closeAll();
      bot.runtime = bot.newRuntime();
      await bot.prepare();
      await look(bot);
    };
    await Promise.all([
      scenario("graceful", 240_000, async () => { const bot = await start("graceful"); await bot.call("restart_browser"); await look(bot); }),
      scenario("earlykill", 240_000, () => killed("earlykill", 2_000)),
      scenario("latekill", 240_000, () => killed("latekill", 42_000)),
    ]);
  },
};

for (const suite of suites) {
  const run = SUITES[suite];
  if (!run) { note("setup", "unknown suite", { suite }); continue; }
  note(suite, "suite begins", { free: await ports([]) });
  await run().catch((error: unknown) => note(suite, "suite failed", { error: String(error) }));
}
pages.close();
await on.close();
note("setup", "left over", { processes: (await processes()).filter((entry) => !/--type=/.test(entry.line)).map((entry) => `${entry.pid}<${entry.ppid} ${entry.name}`) });
writeFileSync(join(out, "finished"), "yes\n");
process.exit(0);
