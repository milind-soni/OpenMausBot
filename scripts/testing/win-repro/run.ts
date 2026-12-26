// Temporary (experiment branch only). plan.json says which engines run which suites.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { closeBrowserSession } from "../../../server/browser-engine.ts";
import { browserRuntimeEnv } from "../../../server/browser-runtime.ts";
import { Bot, buildHelper, engine, note, out, ports, processes, resume, scenario, shared, site, suspend, suspendNext, text, watchWindows, type Shared } from "./kit.ts";

const plan = JSON.parse(readFileSync(new URL("./plan.json", import.meta.url), "utf8")) as { runs: Array<{ engine: string; suites: string[] }> };
note("setup", "plan", { ...plan, node: process.version });

await buildHelper();
const pages = await site();
let enginePath = "";
let on: Shared;

/** Whether the sign-in of /signin still works: its cookie and its localStorage entry. */
const signedIn = async (bot: Bot, label: string) => {
  await bot.call("open", { url: `${pages.url}/who` }, label);
  const cookie = await bot.call("get_text", { selector: "#who" });
  const storage = await bot.call("get_text", { selector: "#result" });
  note(bot.name, "sign-in", { cookie: cookie.text.includes("login=kept"), storage: storage.text.includes("storage:kept") });
};
const kill = async (bot: Bot) => {
  note(bot.name, "daemon killed", { said: (await text("taskkill", ["/PID", String(bot.daemon), "/F"])).slice(0, 160) });
  await sleep(1_000);
  await bot.survey("after the kill");
};

const SUITES: Record<string, (persistent?: boolean) => Promise<void>> = {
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
  async deaths(persistent = false) {
    const each = (name: string, path: string, work: (bot: Bot) => Promise<void>) => scenario(persistent ? `${name}-saved` : name, 200_000, async () => {
      const bot = new Bot(persistent ? `${name}-saved` : name, on, { persistent });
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

  async deathssaved() { await SUITES.deaths!(true); },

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

  /** The turn the daemon dies in, on a browser with saved sign-ins: what the bot is told and how it gets its browser back. */
  async sameturn() {
    const run = (kind: string, waitMs: number, restart: boolean) => scenario(kind, 330_000, async () => {
      const bot = new Bot(kind, on, { persistent: true });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/signin` });
      await bot.record("running");
      await sleep(waitMs);
      await kill(bot);
      await bot.call("get_url", {}, "first call after the kill");
      await bot.call("snapshot", { compact: true }, "second call after the kill");
      if (restart) await bot.call("restart_browser");
      await signedIn(bot, "open in the same turn");
      await bot.survey("afterwards");
      await bot.end();
    });
    await Promise.all([run("sameturn-late", 42_000, true), run("sameturn-early", 2_000, true), run("sameturn-norestart", 42_000, false)]);
  },

  /** restart_browser while something of the bot's own still runs. */
  async restarts() {
    const start = async (kind: string) => {
      const bot = new Bot(kind, on, { persistent: true });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/signin` });
      await bot.record("running");
      return bot;
    };
    await Promise.all([
      scenario("restart-during-wait", 240_000, async () => {
        const bot = await start("restart-during-wait");
        const long = bot.call("wait_for_selector", { selector: "#never", waitTimeoutMs: 40_000 }, "a wait of 40 s");
        await sleep(3_000);
        await bot.call("restart_browser", {}, "restart_browser while the wait runs");
        await long;
        await signedIn(bot, "open afterwards");
        await bot.end();
      }),
      scenario("restart-after-script", 240_000, async () => {
        const bot = await start("restart-after-script");
        // The page never answers this step within the script's time; the script answers without it.
        await bot.call("script", { script: `await page.eval("new Promise((done) => setTimeout(done, 28000))"); return "done";`, timeoutMs: 4_000 }, "a script whose step outlasts it");
        await bot.call("restart_browser", {}, "restart_browser right after the script");
        await bot.call("restart_browser", {}, "restart_browser again");
        await sleep(30_000);
        await signedIn(bot, "open 30 s later");
        await bot.end();
      }),
      scenario("restart-daemon-stalled", 330_000, async () => {
        const bot = await start("restart-daemon-stalled");
        await suspend([bot.daemon]);
        await bot.call("get_url", {}, "call to a daemon that no longer answers");
        await bot.call("restart_browser");
        await signedIn(bot, "open after the restart");
        await bot.survey("afterwards");
        await bot.end();
      }),
    ]);
  },

  /** The app is updated: the new engine meets what the old one left behind. */
  async update() {
    const old: Shared = { ...on, engine: await engine("0.36.0-omb.1") };
    const start = async (kind: string, persistent = true) => {
      const bot = new Bot(kind, old, { persistent });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/signin` });
      await bot.record("running on the old engine");
      await sleep(42_000);
      return bot;
    };
    await Promise.all([
      scenario("update-orphan", 300_000, async () => {
        const bot = await start("update-orphan");
        await kill(bot);
        await bot.serverStartsAgain(on);
        await signedIn(bot, "first open on the new engine");
        await bot.survey("afterwards");
        await bot.end();
        await bot.survey("closed");
      }),
      scenario("update-running", 300_000, async () => {
        const bot = await start("update-running");
        await bot.serverStartsAgain(on);
        await signedIn(bot, "first open on the new engine");
        await bot.survey("afterwards");
        await bot.end();
        await bot.survey("closed");
      }),
      ...["update-stalled", "update-stalled-quit", "update-stalled-sweep"].map((kind) => scenario(kind, 330_000, async () => {
        const bot = await start(kind);
        await suspend([bot.daemon]);
        if (kind === "update-stalled-quit") await bot.sweep("the old server quits", old, 4_000);
        await bot.serverStartsAgain(on, kind === "update-stalled-sweep");
        await bot.survey("before the first call");
        const first = await bot.call("open", { url: `${pages.url}/who` }, "first open on the new engine");
        await signedIn(bot, first.ok ? "open again" : "second open on the new engine");
        await bot.survey("afterwards");
        await bot.end();
        await bot.survey("closed");
      })),
      scenario("update-orphan-temporary", 300_000, async () => {
        const bot = await start("update-orphan-temporary", false);
        await kill(bot);
        await bot.serverStartsAgain(on);
        note(bot.name, "the new server's sweep", { closed: await closeBrowserSession(on.engine, browserRuntimeEnv({ ...bot.spec.env, AGENT_BROWSER_SESSION: bot.session })) });
        await bot.survey("after the sweep");
        await bot.call("open", { url: `${pages.url}/` }, "first open on the new engine");
        await bot.survey("afterwards");
        await bot.end();
      }),
    ]);
  },

  /** Back to the version before: the old engine opens what the new one saved. */
  async goingback() {
    const old: Shared = { ...on, engine: await engine("0.36.0-omb.1") };
    const run = (kind: string, before: (bot: Bot) => Promise<void>) => scenario(kind, 300_000, async () => {
      const bot = new Bot(kind, on, { persistent: true });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/signin` });
      await bot.record("running on the new engine");
      await sleep(42_000);
      await before(bot);
      await bot.serverStartsAgain(old);
      await signedIn(bot, "first open on the old engine");
      await bot.survey("afterwards");
      await bot.end();
    });
    await Promise.all([
      run("back-closed", async (bot) => { note(bot.name, "closed", { closed: await closeBrowserSession(on.engine, browserRuntimeEnv({ ...bot.spec.env, AGENT_BROWSER_SESSION: bot.session })) }); }),
      run("back-running", async () => undefined),
      run("back-killed", kill),
    ]);
  },

  /** Chrome takes 40 s to start, as on a computer that is still waking or scanning it. */
  async slowstartsaved() { await SUITES.slowstart!(true); },
  async slowstart(persistent = false) {
    const kind = persistent ? "slowstart-saved" : "slowstart";
    await scenario(kind, 330_000, async () => {
      const bot = new Bot(kind, on, { persistent });
      await bot.prepare();
      const { caught } = await suspendNext("chrome", 20_000);
      const begun = Date.now();
      const opening = bot.call("open", { url: `${pages.url}/?slowstart` });
      const pid = await caught;
      note(kind, "Chrome suspended", { pid, afterMs: Date.now() - begun });
      await Promise.all([opening, sleep(40_000).then(async () => note(kind, "Chrome runs again", { said: await resume([pid]) }))]);
      await bot.record("after 40 s");
      await bot.call("get_url", {}, "next call");
      await bot.call("get_url", {}, "call after that");
      await bot.call("restart_browser");
      await bot.call("open", { url: `${pages.url}/?slowstart-again` }, "open after restart_browser");
      await bot.survey("afterwards");
      await bot.end();
    });
  },

  /** Chrome runs but never opens its debugging port (its home has no AppData\\Local), until that is put right. */
  async neverportsaved() { await SUITES.neverport!(true); },
  async neverport(persistent = false) {
    const run = (name: string, restart: boolean) => scenario(persistent ? `${name}-saved` : name, 420_000, async () => {
      const kind = persistent ? `${name}-saved` : name;
      const bot = new Bot(kind, on, { home: true, persistent });
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/?${kind}` }, "open, and Chrome never opens its port");
      await bot.survey("after the first answer");
      if (restart) await bot.call("restart_browser");
      else await bot.call("get_url", {}, "next call");
      mkdirSync(join(bot.home, "AppData", "Local"), { recursive: true });
      note(kind, "Chrome can start from now on");
      for (const attempt of [1, 2, 3]) if ((await bot.call("open", { url: `${pages.url}/?${kind}-again` }, `open again, attempt ${attempt}`)).ok) break;
      await bot.call("get_url", {}, "call after that");
      await bot.survey("afterwards");
      await bot.end();
    });
    await Promise.all([run("never-restart", true), run("never-norestart", false)]);
  },

  /** A Chrome that writes a lot to its error stream, which the engine has to keep reading. */
  async chatty() {
    await scenario("chatty", 200_000, async () => {
      const bot = new Bot("chatty", on);
      bot.spec.env.AGENT_BROWSER_ARGS = [bot.spec.env.AGENT_BROWSER_ARGS, "--enable-logging=stderr", "--v=1"].filter(Boolean).join("\n");
      await bot.prepare();
      await bot.call("open", { url: `${pages.url}/` });
      await bot.call("open", { url: `${pages.url}/busy?count=600` }, "open busy page");
      await bot.call("wait_for_text", { text: "fetched 600", waitTimeoutMs: 20_000 });
      for (const attempt of [1, 2, 3]) await bot.call("get_url", {}, `call ${attempt} afterwards`);
      await bot.survey("afterwards");
      await bot.end();
    });
  },

  /** Chrome named to the engine itself, without our launcher, as our own engine tests do it. */
  async direct() {
    const run = (kind: string, options: { direct?: boolean; home?: boolean }) => scenario(kind, 150_000, async () => {
      const bot = new Bot(kind, on, options);
      await bot.prepare();
      const opening = bot.call("open", { url: `${pages.url}/?${kind}` });
      for (const at of [6_000, 14_000]) {
        await Promise.race([opening, sleep(at === 6_000 ? 6_000 : 8_000)]);
        await bot.peek(`after ${at / 1_000} s`);
      }
      await opening;
      await bot.record("running");
      await bot.call("get_url", {}, "next call");
      await bot.call("open", { url: `${pages.url}/?again` }, "open again");
      await bot.end();
    });
    await run("direct", { direct: true });
  },

  /** Eight bots at once. */
  async eight() {
    await scenario("eight", 280_000, async () => {
      const bots = Array.from({ length: 8 }, (_, index) => new Bot(`eight${index + 1}`, on));
      await Promise.all(bots.map((bot) => bot.prepare()));
      const opened = await Promise.all(bots.map((bot) => bot.call("open", { url: `${pages.url}/?${bot.name}` })));
      const again = await Promise.all(bots.map((bot) => bot.call("get_url")));
      note("eight", "opened", { ok: opened.filter((answer) => answer.ok).length, answered: again.filter((answer, index) => answer.text.includes(bots[index]!.name)).length, ms: opened.map((answer) => answer.ms) });
      await Promise.all(bots.map((bot) => bot.end()));
    });
  },

  /** The engine's own tests, the ones written for this. */
  async enginetests() {
    const tests = join(dirname(process.env.WIN_REPRO_ENGINE_FILE ?? ""), "agent-browser-tests.exe");
    if (!existsSync(tests)) { note("enginetests", "none here"); return; }
    for (const name of [
      "native::cdp::windows_process::tests::", "native::daemon::tests::daemon_outlives_its_parents_stderr_pipe",
      "connection::tests::daemon_requires_published_port", "connection::tests::test_is_transient_error_read_timeout_windows",
      "native::cdp::chrome::tests::test_chrome_child_has_no_console", "native::cdp::chrome::tests::test_silent_chrome_ends_the_wait_for_devtools",
    ]) {
      const said = await text(tests, [...(name.endsWith("::") ? [] : ["--exact"]), name], undefined, 240_000);
      note("enginetests", name, { result: /test result: [^\n]*/.exec(said)?.[0] ?? said.slice(-600), failures: said.includes("FAILED") ? said.slice(0, 1_500) : undefined });
    }
  },
};

for (const run of plan.runs) {
  enginePath = await engine(run.engine);
  on = await shared(enginePath);
  const stopWatching = watchWindows(run.engine);
  for (const suite of run.suites) {
    const work = SUITES[suite];
    if (!work) { note("setup", "unknown suite", { suite }); continue; }
    note(suite, "suite begins", { engine: run.engine, free: await ports([]) });
    await work.call(SUITES).catch((error: unknown) => note(suite, "suite failed", { error: String(error) }));
  }
  stopWatching();
  await on.close();
  note("setup", "left over", { engine: run.engine, processes: (await processes()).filter((entry) => !/--type=/.test(entry.line)).map((entry) => `${entry.pid}<${entry.ppid} ${entry.name}`) });
}
pages.close();
writeFileSync(join(out, "finished"), "yes\n");
process.exit(0);
