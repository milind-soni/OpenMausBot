// A team's own layout, in the real app on a real Team Cloud in headless Chrome, with real mouse clicks. Rui, a User, makes
// a bot for everyone and talks to it. Marta finds it in her list and gets a conversation of her own that neither Rui nor
// the Owner can read. Rui takes it back from everyone and her open page loses it. His Personal bot is never hers. His list
// outlives every size his window takes. The Owner turns the layout off for the team and gets the earlier one. Run with OMB_UI_E2E=1; OMB_TEAM_LAYOUT_SHOTS=DIR keeps
// the screenshots.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { WELCOME_VERSION } from "../../electron/onboarding-record.mjs";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { SPOTLIGHTS } from "../../src/lib/first-conversation.ts";
import { TOUR_STEPS } from "../../src/lib/guided-tour.ts";
import { NOTICES } from "../../src/lib/notices.ts";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "./cloud-send-fixture.ts";
import { agentBrowser, ensureUiBrowser, sessionEnv } from "./control-omb-ui.ts";
import { mountPreview, REPO_ROOT } from "./preview-fixture.ts";

const enabled = process.env.OMB_UI_E2E === "1";
if (!enabled) console.info("skipping the team layout UI e2e: set OMB_UI_E2E=1");

const SHOTS = process.env.OMB_TEAM_LAYOUT_SHOTS || join(REPO_ROOT, ".omb-scratch", "team-layout");
const PEOPLE = { olive: "owner", rui: "member", marta: "member" } as const;
type Who = keyof typeof PEOPLE;
const address = (who: Who) => `${who}@acme.test`;

type Bot = { id: string; name: string; threadId: string; mainThreadId?: string; access?: unknown; yourAccess?: string; defaultBot?: { person?: string }; tasks?: Array<{ threadId: string; private?: boolean }> };
type App = Awaited<ReturnType<typeof openAs>>;

let fx: CloudSendFixture, team: CloudTeamFixture;
let tools: { binary: string; chrome: string | null };
const tokens = {} as Record<Who, string>;
const apps: App[] = [];

const botsOf = async (who: Who) => (await team.as(tokens[who], "GET", "/api/bots?messages=0")).body.bots as Bot[];
const botNamed = async (who: Who, name: string) => (await botsOf(who)).find((bot) => bot.name === name);
const readsThread = async (who: Who, threadId: string) => (await team.as(tokens[who], "GET", `/api/threads/${threadId}/messages?limit=5`)).status;

async function openAs(who: Who) {
  const preview = await mountPreview({ info: { url: team.base } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html", title: "Team layout",
    logLevel: "warn", proxyHeaders: { ...fx.edge, authorization: `Bearer ${tokens[who]}` } });
  // agent-browser 0.37 refuses a socket path over 103 bytes, and it lives under this home.
  const home = join(fx.root, `l${apps.length}`);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const env = sessionEnv({ home, session: `l${apps.length}`, chrome: tools.chrome });
  const browser = (...args: string[]) => agentBrowser(tools.binary, env, args, 120_000);
  await browser("set", "viewport", "1280", "800");
  const evaluate = async <T>(js: string) => (await browser("eval", js)).result as T;
  await browser("open", new URL("/package.json", preview.previewUrl).href);
  await evaluate(`(() => { for (const notice of ${JSON.stringify(NOTICES)}) localStorage.setItem(notice, "1"); return true; })()`);
  await browser("open", preview.previewUrl);
  await evaluate(`(() => { window.__pageErrors = []; window.addEventListener("error", (event) => window.__pageErrors.push(String(event.error?.stack ?? event.message).slice(0, 1500))); return true; })()`);
  const until = (js: string, timeout = 60_000) => expect.poll(() => evaluate<boolean>(`Boolean(${js})`), { timeout, interval: 400 }).toBe(true).catch(async (cause: unknown) => {
    await browser("screenshot", join(SHOTS, `failed-${who}.png`)).catch(() => {});
    const errors = await evaluate<string>("JSON.stringify(window.__pageErrors ?? null)").catch(() => "the page did not answer");
    throw new Error(`${js} never held for ${who}; page errors: ${errors}`, { cause });
  });
  const shows = (selector: string) => until(`document.querySelector(${JSON.stringify(selector)})`);
  /** A real press where the control is, so one that something covers, or that takes no pointer, fails here. */
  const press = async (selector: string) => { await shows(selector); await browser("click", selector); };
  const type = async (selector: string, text: string) => { await shows(selector); await browser("fill", selector, text); };
  const app = {
    evaluate, until, shows, press, type,
    size: (width: number, height: number) => browser("set", "viewport", String(width), String(height)),
    rows: () => evaluate<string[]>("[...document.querySelectorAll('[data-sidebar-bot-row]')].map((row) => row.dataset.sidebarBotRow)"),
    chat: () => evaluate<string>("document.querySelector('main')?.innerText ?? ''"),
    async open(bot: Bot) {
      await press(`[data-sidebar-bot-row="${bot.id}"]`);
      await until(`document.querySelector('[data-chathead-pill]')?.innerText.includes(${JSON.stringify(bot.name)}) && document.querySelector('textarea[placeholder="Message ${bot.name}"]')`);
    },
    async say(text: string) {
      await type('textarea[placeholder^="Message"]', text);
      await browser("press", "Enter");
      await expect.poll(app.chat, { timeout: 60_000 }).toContain(text);
    },
    async makeBot(name: string, card: "Personal assistant" | "Teammate") {
      await press("[data-sidebar-top-buttons] button:not([data-sidebar-search])");
      await press('[data-menu-key="bot"]');
      await type("[data-create-bot] input", name);
      await evaluate(`[...document.querySelectorAll('[data-create-bot] label')].find((one) => one.innerText.trim().startsWith(${JSON.stringify(card)})).setAttribute("data-journey", ""); true`);
      await press("[data-journey]");
      await app.shot(`create-${name}`);
      await press('[data-create-bot] button[type="submit"]');
      await until("!document.querySelector('[data-create-bot]')");
      await until(`document.querySelector('[data-chathead-pill]')?.innerText.includes(${JSON.stringify(name)})`);
    },
    async shot(name: string) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await browser("screenshot", join(SHOTS, `${name}.png`));
    },
    errors: () => evaluate<string[]>("window.__pageErrors"),
    async close() {
      await browser("close").catch(() => {});
      await preview.close();
    },
  };
  apps.push(app);
  await shows("[data-team-sidebar] [data-team-row]");
  return app;
}

(enabled ? describe : describe.skip)("a team's own layout, in the real app", () => {
  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    tools = await ensureUiBrowser(process.env);
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-layout-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-layout", name: "Acme" } });
    team = fx.team!;
    for (const who of Object.keys(PEOPLE) as Who[]) tokens[who] = (await team.pair({ email: address(who), role: PEOPLE[who] })).token!;
    const onboarding = { completedAt: new Date().toISOString(), version: WELCOME_VERSION, hintsSeen: [...TOUR_STEPS.map((step) => step.id), ...SPOTLIGHTS, "cloud-welcome-done", "cloud-setup-hidden"] };
    expect((await team.as(tokens.olive, "PATCH", "/api/config", { onboarding, language: "en" })).status).toBe(200);
    for (const who of Object.keys(PEOPLE) as Who[]) {
      await team.as(tokens[who], "PUT", "/api/me/welcome", { welcomed: true });
      const own = (await botsOf(who)).find((bot) => bot.defaultBot?.person === address(who))!;
      expect((await team.as(tokens[who], "PATCH", `/api/bots/${own.id}`, { welcomed: true })).status).toBe(200);
    }
  }, hostTimeout(300_000));
  afterAll(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await fx?.close();
  }, hostTimeout(120_000));

  it("a bot made for everyone gives each person a conversation of their own, until its maker takes it back", async () => {
    const rui = await openAs("rui"), marta = await openAs("marta");
    await rui.shows('[data-bot-reach="own"]');
    await rui.makeBot("Quotes", "Teammate");
    const quotes = (await botNamed("rui", "Quotes"))!;
    expect(quotes).toMatchObject({ yourAccess: "edit", access: { everyone: "chat", people: {} } });
    expect(await rui.evaluate("document.querySelector('main [data-bot-reach]')?.innerText")).toBe("Share");
    await rui.say("Ten seats for Acorn, please");
    await rui.shot("rui-talks");

    await marta.open(quotes);
    expect(await marta.chat(), "she starts in a conversation of her own").not.toContain("Ten seats for Acorn");
    expect(await marta.evaluate("document.querySelector('main [data-bot-reach]')"), "and may not share it").toBeNull();
    await marta.say("What does one seat cost?");
    await marta.shot("marta-talks");
    const hers = (await botNamed("marta", "Quotes"))!.tasks!.find((task) => task.private)!.threadId;
    expect([await readsThread("marta", hers), await readsThread("rui", hers), await readsThread("olive", hers)]).toEqual([200, 404, 404]);
    expect(await rui.chat()).not.toContain("What does one seat cost?");

    await rui.press("main [data-bot-reach]");
    await rui.press('[data-share-row="everyone"] button');
    await rui.press('[role="menu"] [data-menu-key="none"]');
    await rui.shot("rui-takes-it-back");
    await marta.until(`!document.querySelector('[data-sidebar-bot-row="${quotes.id}"]')`);
    expect(await botNamed("marta", "Quotes")).toBeUndefined();
    await marta.shot("marta-without-it");
    expect([await rui.errors(), await marta.errors()]).toEqual([[], []]);
    await rui.press("[data-share-sheet] button[type=submit], [data-sheet] button[type=submit]");

    await rui.makeBot("Diary", "Personal assistant");
    const diary = (await botNamed("rui", "Diary"))!;
    expect(diary.access).toEqual({ everyone: "none", people: {} });
    expect(await rui.evaluate("document.querySelector('main [data-bot-reach]')?.innerText")).toBe("Private");
    expect([await botNamed("marta", "Diary"), (await marta.rows()).includes(diary.id)]).toEqual([undefined, false]);
    expect((await team.as(tokens.marta, "POST", `/api/bots/${diary.id}/messages`, { text: "hello" })).status).toBe(404);
  }, hostTimeout(420_000));

  it("the list outlives a turned phone and a narrowed window, and nothing but the list scrolls when it is long", async () => {
    const rui = await openAs("rui");
    for (const from of ["marta", "olive"] as const) expect((await team.as(tokens[from], "POST", "/api/team/direct", { peer: address("rui"), text: "Lunch?", nonce: randomUUID() })).status).toBeLessThan(300);
    await rui.until("document.querySelectorAll('[data-team-row] .sr-only').length > 1");
    const rows = await rui.evaluate<number>("document.querySelectorAll('[data-team-row]').length");
    for (const [width, height] of [[390, 844], [844, 390], [390, 844], [1280, 800], [1280, 200]] as const) {
      await rui.size(width, height);
      await rui.until(`innerWidth === ${width} && document.querySelectorAll('[data-team-row]').length === ${rows}`);
      expect(await rui.evaluate("document.scrollingElement.scrollHeight - innerHeight"), `at ${width} by ${height}`).toBe(0);
    }
    await rui.shot("rui-short-window");
    expect(await rui.errors()).toEqual([]);
  }, hostTimeout(180_000));

  it("only the team's Owner and Admins are offered the Team page, and turning the layout off brings the earlier one back", async () => {
    const olive = await openAs("olive"), marta = await openAs("marta");
    const offered = async (app: App) => {
      await app.press("[data-sidebar-account]");
      await app.shows('[data-menu-key="settings"]');
      return app.evaluate<boolean>("Boolean(document.querySelector('[data-menu-key=\"team\"]'))");
    };
    expect([await offered(olive), await offered(marta)]).toEqual([true, false]);
    await olive.shot("olive-account-menu");
    expect((await team.as(tokens.olive, "PATCH", "/api/config", { features: { teamLayout: false } })).status).toBe(200);
    await marta.until("!document.querySelector('[data-team-sidebar]') && document.querySelector('[data-sidebar-bot-row]')");
    await marta.shot("marta-earlier-layout");
    expect((await team.as(tokens.olive, "PATCH", "/api/config", { features: { teamLayout: true } })).status).toBe(200);
    await marta.shows("[data-team-sidebar] [data-team-row]");
    expect([await olive.errors(), await marta.errors()]).toEqual([[], []]);
  }, hostTimeout(300_000));
});
