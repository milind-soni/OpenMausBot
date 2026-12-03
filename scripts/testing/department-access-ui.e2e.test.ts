// A department's people list as the access itself, and the Team sidebar it leaves clean, in the real app in headless
// Chrome on a Team Cloud: a member ticked into a department sees and chats with its restricted bots (one added later
// too), a Lead edits them and saves the people, and unticking takes it all away. The sidebar shows a department's name
// alone on its line, and the row of a default group nobody opened looks like, and stays where, the group it becomes.
// Run with OMB_UI_E2E=1; OMB_DEPARTMENT_SHOTS=DIR keeps the screenshots.
import { randomBytes } from "node:crypto";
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
if (!enabled) console.info("skipping the department access UI e2e: set OMB_UI_E2E=1");

const SHOTS = process.env.OMB_DEPARTMENT_SHOTS || join(REPO_ROOT, ".omb-scratch", "department-access");
const OLIVE = { email: "olive.hartmann@acme.test", role: "owner" as const };
const MIRA = { email: "mira.castellanos@acme.test", role: "member" as const };
const LEO = { email: "leo.okafor@acme.test", role: "member" as const };
const OTHERS = ["anneliese.vandenberg", "bartholomew.fitzgerald", "chidi.anagonye", "dana.kowalski", "emeka.nwosu", "farah.al-sayed", "gus.lindqvist", "hana.takahashi", "ines.moreau"]
  .map((name) => ({ email: `${name}@acme.test`, role: "member" as const }));
const DISMISS = `(() => { [...document.querySelectorAll('[role="dialog"] button, dialog button')].find((button) => button.textContent.trim() === "Not now")?.click(); return true; })()`;

type Bot = { id: string; name: string; yourAccess?: string };

let fx: CloudSendFixture, team: CloudTeamFixture;
let tools: { binary: string; chrome: string | null };
let olive = "", mira = "", leo = "";
const sales: Bot[] = [];
/** Olive's own bot, shared with nobody and in no department. */
let scratch: Bot;

const botsOf = async (token: string) => ((await team.as(token, "GET", "/api/bots")).body.bots as Bot[]);
const salesSeenBy = async (token: string) => (await botsOf(token)).filter((bot) => sales.some((one) => one.id === bot.id)).map((bot) => `${bot.name}:${bot.yourAccess}`).sort();
const people = (...list: Array<{ email: string; lead?: boolean; role?: string }>) => ({ people: list.map((person) => ({ name: person.email, ...person })) });

async function openApp(token: string, session = "d0") {
  const preview = await mountPreview({ info: { url: team.base } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html", title: "Departments",
    logLevel: "warn", proxyHeaders: { ...fx.edge, authorization: `Bearer ${token}` } });
  // agent-browser 0.37 refuses a socket path over 103 bytes, and it lives under this home.
  const home = join(fx.root, `b-${session}`);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const socketDir = process.env.AGENT_BROWSER_SOCKET_DIR || (process.platform === "win32" ? undefined : `/tmp/omb-dept-${process.pid}-${session}`);
  if (socketDir) mkdirSync(socketDir, { recursive: true });
  const env = { ...sessionEnv({ home, session, chrome: tools.chrome }), ...(socketDir ? { AGENT_BROWSER_SOCKET_DIR: socketDir } : {}) };
  const browser = (...args: string[]) => agentBrowser(tools.binary, env, args, 120_000);
  await browser("set", "viewport", "1440", "900");
  const evaluate = async <T>(js: string) => (await browser("eval", js)).result as T;
  await browser("open", new URL("/package.json", preview.previewUrl).href);
  await evaluate(`(() => { for (const notice of ${JSON.stringify(NOTICES)}) localStorage.setItem(notice, "1"); return true; })()`);
  await browser("open", preview.previewUrl);
  const until = (js: string, timeout = 60_000) => expect.poll(() => evaluate<boolean>(`Boolean(${js})`), { timeout, interval: 400 }).toBe(true).catch(async (cause: unknown) => {
    await browser("screenshot", join(SHOTS, "failed.png")).catch(() => {});
    throw new Error(`${js} never held`, { cause });
  });
  const skin = async (name: string) => {
    await evaluate(`import('/src/lib/skins.ts').then(({ applySkin }) => { applySkin(${JSON.stringify(name)}); return true; })`);
    await new Promise((resolve) => setTimeout(resolve, 700));
  };
  return {
    evaluate, until, browser,
    async ready() {
      await until(`${DISMISS} && (document.querySelector('[data-team-side-option="team"]')?.click(), document.querySelector('[data-section="Sales"]'))`);
      for (const label of ["Skip setup", "Hide setup"]) {
        await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})?.click(); true`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await evaluate(DISMISS);
    },
    /** Midnight and Daylight at 1440, then Midnight at 900. */
    async pictures(name: string) {
      for (const one of ["midnight", "daylight"]) {
        await skin(one);
        await browser("screenshot", join(SHOTS, `${name}-1440-${one}.png`));
      }
      await skin("midnight");
      await browser("set", "viewport", "900", "800");
      await new Promise((resolve) => setTimeout(resolve, 700));
      await browser("screenshot", join(SHOTS, `${name}-900-midnight.png`));
      await browser("set", "viewport", "1440", "900");
      await new Promise((resolve) => setTimeout(resolve, 700));
    },
    async close() {
      await browser("close").catch(() => {});
      await preview.close();
    },
  };
}

/** The sidebar's rows from top to bottom: each department line, bot and group, by what a person reads. */
const ROWS = `[...document.querySelectorAll('[data-section], [data-sidebar-group-row], [data-sidebar-bot-row], [data-bot-id]')].map((row) => (row.dataset.section !== undefined ? '# ' + row.dataset.section : row.querySelector('.truncate')?.textContent ?? '').trim()).filter(Boolean)`;

(enabled ? describe : describe.skip)("a department's people and its group, in the real app on a Team Cloud", () => {
  let app: Awaited<ReturnType<typeof openApp>> | null = null, hers: Awaited<ReturnType<typeof openApp>> | null = null;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    tools = await ensureUiBrowser(process.env);
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-departments-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-departments-ui", name: "Acme" } });
    team = fx.team!;
    olive = (await team.pair(OLIVE)).token!;
    mira = (await team.pair(MIRA)).token!;
    leo = (await team.pair(LEO)).token!;
    for (const other of OTHERS) await team.pair(other);
    const onboarding = { completedAt: new Date().toISOString(), version: WELCOME_VERSION, hintsSeen: [...TOUR_STEPS.map((step) => step.id), ...SPOTLIGHTS, "cloud-welcome-done", "cloud-setup-hidden"] };
    expect((await team.as(olive, "PATCH", "/api/config", { onboarding, language: "en" })).status).toBe(200);
    for (const token of [olive, mira, leo]) await team.as(token, "PUT", "/api/me/welcome", { welcomed: true });
    const bot = async (name: string, open = false) => {
      const made = await team.as(olive, "POST", "/api/bots", { name, ...(open ? { visibility: "everyone" } : {}) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.bot as Bot;
    };
    for (const name of ["Closer", "Prospector"]) sales.push(await bot(name));
    const support = [await bot("Helper", true), await bot("Triage", true)];
    scratch = await bot("Scratch");
    for (const [name, bots] of [["Sales", sales], ["Support", support], ["Legal", []]] as const) {
      const made = await team.as(olive, "POST", "/api/sidebar-sections", { name, botIds: bots.map((one) => one.id) });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
    }
  }, hostTimeout(300_000));

  afterAll(async () => {
    await app?.close().catch(() => {});
    await hers?.close().catch(() => {});
    await fx?.close();
  }, hostTimeout(120_000));

  it("gives a ticked member the department's bots, a Lead the people, and takes both away with the tick", async () => {
    expect(await salesSeenBy(mira), "Olive's bots are hers until shared").toEqual([]);
    expect((await team.as(olive, "PUT", "/api/sidebar-sections/members?section=Sales", people(MIRA))).status).toBe(200);
    expect(await salesSeenBy(mira)).toEqual(["Closer:chat", "Prospector:chat"]);
    expect(await salesSeenBy(leo)).toEqual([]);
    expect((await botsOf(olive)).filter((bot) => (bot as { departmentShared?: boolean }).departmentShared).map((bot) => bot.name).sort(), "which puts them on Olive's Team side").toEqual(["Closer", "Prospector"]);

    // A bot that joins the department later needs no second step.
    const made = await team.as(olive, "POST", "/api/bots", { name: "Quoter" });
    sales.push(made.body.bot as Bot);
    expect((await team.as(olive, "PUT", "/api/sidebar-sections?section=Sales", { addBotIds: [made.body.bot.id], removeBotIds: [] })).status).toBe(200);
    expect(await salesSeenBy(mira)).toEqual(["Closer:chat", "Prospector:chat", "Quoter:chat"]);
    const said = await team.as(mira, "POST", `/api/bots/${made.body.bot.id}/messages`, { text: "What is our list price?" });
    expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);

    // A member cannot change the people; a Lead can, and edits the department's bots.
    expect((await team.as(mira, "PUT", "/api/sidebar-sections/members?section=Sales", people(MIRA, LEO))).status).toBe(404);
    expect((await team.as(olive, "PUT", "/api/sidebar-sections/members?section=Sales", people({ ...MIRA, lead: true }))).status).toBe(200);
    expect(await salesSeenBy(mira)).toEqual(["Closer:edit", "Prospector:edit", "Quoter:edit"]);
    expect((await team.as(mira, "PUT", "/api/sidebar-sections/members?section=Sales", people({ ...MIRA, lead: true }, LEO))).status).toBe(200);
    expect(await salesSeenBy(leo)).toEqual(["Closer:chat", "Prospector:chat", "Quoter:chat"]);
    expect((await team.as(mira, "PUT", "/api/sidebar-sections/members?section=Support", people(MIRA))).status, "never another department").toBe(404);
    expect((await team.as(mira, "PATCH", "/api/sidebar-sections?section=Sales", { name: "Revenue" })).status, "nor its name").toBe(403);
    expect((await team.as(mira, "PUT", "/api/section-context?section=Sales", { text: "Quote in euros." })).status).toBe(200);
    expect((await team.as(leo, "PUT", "/api/section-context?section=Sales", { text: "Leo was here." })).status).toBe(404);

    // Off the list, off the bots: at once, with nothing left behind on a bot.
    expect((await team.as(olive, "PUT", "/api/sidebar-sections/members?section=Sales", people({ ...MIRA, lead: true }))).status).toBe(200);
    expect(await salesSeenBy(leo)).toEqual([]);
    expect((await team.as(leo, "GET", `/api/bots/${sales[0]!.id}`)).status).toBe(404);
  }, hostTimeout(180_000));

  it("keeps the sidebar to names, and a default group's row the same before and after it is opened", async () => {
    app = await openApp(olive);
    await app.ready();
    await app.until(`document.querySelector('[data-default-group="Sales"] [data-sidebar-group-row]') && document.querySelector('[data-default-group="team"] [data-sidebar-group-row]')`);
    expect(await app.evaluate<number>(`document.querySelectorAll('[data-section-people]').length`), "no people pill on a department's line").toBe(0);
    const sidebar = () => app!.evaluate<string>(`(document.querySelector('[data-team-side-option]')?.closest('aside, nav') ?? document.body).innerText`);
    expect(await sidebar()).not.toMatch(/\bDefault\b|\d+ bots|\d+ people/);
    const before = await app.evaluate<string[]>(ROWS);
    const look = (selector: string) => app!.evaluate<{ text: string; height: number; icon: string }>(`(() => { const row = document.querySelector(${JSON.stringify(selector)}); const box = row.getBoundingClientRect();
      return { text: row.innerText.replace(/\\s+/g, ' ').trim(), height: Math.round(box.height), icon: row.querySelector('svg, img')?.outerHTML.slice(0, 80) ?? '' }; })()`);
    const stand = { sales: await look(`[data-default-group="Sales"] [data-sidebar-group-row]`), everyone: await look(`[data-default-group="team"] [data-sidebar-group-row]`),
      real: null as null | Awaited<ReturnType<typeof look>> };
    await app.pictures("01-sidebar-before-opening");

    // Opening each default group makes it; its row stays where it was and reads the same.
    await app.evaluate(`document.querySelector('[data-default-group="Sales"] [data-sidebar-group-row]').click(); true`);
    await app.until(`!document.querySelector('[data-default-group="Sales"]') && [...document.querySelectorAll('[data-sidebar-group-row]')].some((row) => !row.dataset.sidebarGroupRow.startsWith('default-group:'))`);
    await app.evaluate(`document.querySelector('[data-default-group="team"] [data-sidebar-group-row]').click(); true`);
    await app.until(`!document.querySelector('[data-default-group="team"]')`);
    // Back on the bot that was open, so the two pictures differ only by what opening a group changed.
    await app.evaluate(`document.querySelector('[data-sidebar-bot-row="${sales[2]!.id}"]').click(); true`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await app.evaluate(`document.querySelector('[data-default-group], [data-section="Sales"]').scrollIntoView({ block: 'center' }); true`);
    const groups = (await team.as(olive, "GET", "/api/bots?messages=0")).body.groups as Array<{ id: string; name: string; defaultKind?: string }>;
    const salesGroup = groups.find((group) => group.defaultKind === "department")!, everyone = groups.find((group) => group.defaultKind === "team")!;
    expect([salesGroup.name, everyone.name]).toEqual(["Sales", "Everyone"]);
    expect(await app.evaluate<string[]>(ROWS), "nothing moved").toEqual(before);
    const real = await look(`[data-sidebar-group-row="${salesGroup.id}"]`);
    expect({ text: real.text.split(" ")[0], height: real.height, icon: real.icon }).toEqual({ text: stand.sales.text.split(" ")[0], height: stand.sales.height, icon: stand.sales.icon });
    expect((await look(`[data-sidebar-group-row="${everyone.id}"]`)).icon).toBe(stand.everyone.icon);
    expect(await sidebar()).not.toMatch(/Group chats/);
    await app.pictures("02-sidebar-after-opening");

    // The people: one list of the Organization's members, a tick, a star and a role.
    await app.evaluate(`document.querySelector('[data-section="Sales"] button[aria-label="Department actions for Sales"], [data-section="Sales"] button[aria-haspopup]')?.click(); true`);
    if (!(await app.evaluate<boolean>(`Boolean(document.querySelector('[data-team-people]'))`))) {
      await app.evaluate(`(() => { const line = document.querySelector('[data-section="Sales"]'); const box = line.getBoundingClientRect();
        line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 8 })); return true; })()`);
    }
    await app.until(`document.querySelector('[data-team-people]')`);
    expect(await app.evaluate<boolean>(`Boolean(document.querySelector('[data-team-default-group]'))`), "the row is the way in").toBe(false);
    await app.evaluate(`document.querySelector('[data-team-people]').click(); true`);
    await app.until(`document.querySelectorAll('[role="dialog"] [data-person-row]').length >= 12`);
    const dialog = await app.evaluate<string>(`document.querySelector('[role="dialog"]').innerText`);
    expect(dialog).toContain("Mira Castellanos");
    expect(dialog).toContain("Bartholomew Fitzgerald");
    expect(dialog).not.toMatch(/Add person|Also grant|Email \\(optional\\)/);
    expect(await app.evaluate<string[]>(`[...document.querySelectorAll('[data-person-row] [role="checkbox"][aria-checked="true"]')].map((box) => box.closest('[data-person-row]').dataset.personRow)`)).toEqual([MIRA.email]);
    expect(await app.evaluate<boolean>(`(() => { const list = document.querySelector('[data-people-list]'); return list.scrollHeight > list.clientHeight; })()`), "more people than fit").toBe(true);
    for (const email of [LEO.email, "anneliese.vandenberg@acme.test"]) await app.evaluate(`document.querySelector('[data-person-row="${email}"] [role="checkbox"]').click(); true`);
    await app.until(`document.querySelector('[data-person-row="${LEO.email}"] input')`);
    expect(await app.evaluate<string[]>(`[...document.querySelectorAll('[data-person-row]')].slice(0, 2).map((row) => row.dataset.personRow)`), "who is in the department comes first").toEqual([MIRA.email, "anneliese.vandenberg@acme.test"]);
    expect(await app.evaluate<string | null>(`document.querySelector('[data-people-more]')?.dataset.peopleMore ?? null`), "and the list says there is more below").toBe("below");
    await app.evaluate(`(() => { const role = document.querySelector('[data-person-row="${MIRA.email}"] input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(role, 'Head of Sales'); role.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await app.pictures("03-people-dialog");
    await app.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.trim() === "Save").click(); true`);
    await app.until(`!document.querySelector('[data-people-list]')`);
    expect(await salesSeenBy(leo)).toEqual(["Closer:chat", "Prospector:chat", "Quoter:chat"]);

    // "Just me" lists what is hers alone: no people row, no group chats, no empty department, no bots to manage.
    expect(await app.evaluate<boolean>(`Boolean(document.querySelector('[data-section="Legal"]'))`), "an empty department is on the Team side").toBe(true);
    await app.evaluate(`document.querySelector('[data-team-side-option="me"]').click(); true`);
    await app.until(`document.querySelector('[data-sidebar-bot-row="${scratch.id}"]') && !document.querySelector('[data-sidebar-group-row]')`);
    expect(await app.evaluate<number>(`document.querySelectorAll('[data-default-group], [data-section="Legal"]').length`)).toBe(0);
    expect(await sidebar()).not.toMatch(/Everyone|Add bots|Manage bots|Anneliese/);
    await app.browser("screenshot", join(SHOTS, "04-sidebar-just-me-1440-midnight.png"));
    await app.evaluate(`document.querySelector('[data-team-side-option="team"]').click(); true`);
    await app.until(`document.querySelector('[data-sidebar-group-row]')`);
  }, hostTimeout(300_000));

  it("gives the department's people its group, follows the list live in a member's app, and lets a Lead manage people there", async () => {
    const members = "/api/sidebar-sections/members?section=Sales";
    expect((await team.as(olive, "PUT", members, people({ ...MIRA, lead: true }))).status).toBe(200);
    // The department's group, which Olive opened: its people see it and write in it, nobody else learns it exists.
    expect((await team.as(leo, "POST", "/api/groups/default", { kind: "department", section: "Sales" })).status).toBe(404);
    const opened = await team.as(mira, "POST", "/api/groups/default", { kind: "department", section: "Sales" });
    expect([200, 201], JSON.stringify(opened.body)).toContain(opened.status);
    const room = opened.body.group as { id: string; threadId: string };
    const said = await team.as(mira, "POST", `/api/groups/${room.id}/messages`, { text: "Morning, Sales.", threadId: room.threadId });
    expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);
    const roomsOf = async (token: string) => ((await team.as(token, "GET", "/api/bots?messages=0")).body.groups as Array<{ id: string }>).map((group) => group.id);
    expect(await roomsOf(leo)).not.toContain(room.id);
    expect((await team.as(olive, "PUT", members, people({ ...MIRA, lead: true }, LEO))).status).toBe(200);
    expect(await roomsOf(leo), "someone ticked in later sees the group that was already there").toContain(room.id);

    // Mira's own app, left open: the bots leave when Olive unticks her and come back with the tick, with no reload.
    hers = await openApp(mira, "m0");
    await hers.ready();
    const closer = `[data-sidebar-bot-row="${sales[0]!.id}"]`;
    await hers.until(`document.querySelector('${closer}')`);
    await hers.evaluate("window.__stayed = true");
    expect((await team.as(olive, "PUT", members, people(LEO))).status).toBe(200);
    await hers.until(`!document.querySelector('${closer}') && !document.querySelector('[data-sidebar-group-row="${room.id}"]')`);
    expect((await team.as(olive, "PUT", members, people({ ...MIRA, lead: true }, LEO))).status).toBe(200);
    // With nothing of the team's left to show, the app had moved her to "Just me"; the bots are back there too.
    await hers.until(`document.querySelector('${closer}')`);
    await hers.until(`(document.querySelector('[data-team-side-option="team"]')?.click(), document.querySelector('${closer}') && document.querySelector('[data-sidebar-group-row="${room.id}"]'))`);
    expect(await hers.evaluate<boolean>("window.__stayed === true"), "the page was never loaded again").toBe(true);

    // She is a Lead, not an Admin: Manage people is on her department's menu, and what she saves is kept.
    await hers.evaluate(`document.querySelector('[data-section="Sales"] button[aria-haspopup]').click(); true`);
    await hers.until(`document.querySelector('[data-team-people]')`);
    expect(await hers.evaluate<string[]>(`["bots", "people", "rename", "delete", "settings"].filter((item) => document.querySelector('[data-team-' + item + ']'))`), "what a Lead looks after, and nothing an admin alone may do").toEqual(["bots", "people"]);
    await hers.evaluate(`document.querySelector('[data-team-people]').click(); true`);
    await hers.until(`document.querySelectorAll('[role="dialog"] [data-person-row]').length >= 12`);
    await hers.evaluate(`document.querySelector('[data-person-row="chidi.anagonye@acme.test"] [role="checkbox"]').click(); true`);
    await hers.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.trim() === "Save").click(); true`);
    await hers.until(`!document.querySelector('[data-people-list]')`);
    const saved = (await team.as(olive, "GET", "/api/sidebar-sections/meta")).body.members.Sales as Array<{ email: string; lead?: boolean }>;
    expect(saved.map((person) => `${person.email}${person.lead ? "*" : ""}`).sort()).toEqual(["chidi.anagonye@acme.test", LEO.email, `${MIRA.email}*`].sort());
    // A Lead moves a bot she can edit out of her department; once it is out she cannot edit it, so she cannot take it back.
    const quoter = sales[2]!.id, move = (token: string, body: unknown) => team.as(token, "PUT", "/api/sidebar-sections/bots?section=Sales", body);
    expect((await move(leo, { addBotIds: [], removeBotIds: [quoter] })).status, "a member who is no Lead").toBe(404);
    expect((await move(mira, { addBotIds: [], removeBotIds: [quoter] })).status).toBe(200);
    expect(await salesSeenBy(mira)).toEqual(["Closer:edit", "Prospector:edit"]);
    expect((await move(mira, { addBotIds: [quoter], removeBotIds: [] })).status).toBeGreaterThanOrEqual(403);
    expect((await team.as(mira, "PUT", "/api/sidebar-sections?section=Sales", { addBotIds: [quoter], removeBotIds: [] })).status, "the admin's route stays the admin's").toBe(403);
    expect((await team.as(olive, "PUT", "/api/sidebar-sections?section=Sales", { addBotIds: [quoter], removeBotIds: [] })).status).toBe(200);
    expect(await salesSeenBy(mira)).toEqual(["Closer:edit", "Prospector:edit", "Quoter:edit"]);

    // Support has no Lead in her: its menu offers her no people.
    await hers.evaluate(`document.querySelector('[data-section="Support"] button[aria-haspopup]').click(); true`);
    await hers.until(`document.querySelector('[role="menu"]')`);
    expect(await hers.evaluate<boolean>(`Boolean(document.querySelector('[data-team-people]'))`)).toBe(false);
  }, hostTimeout(300_000));

  it("shows the department in a shared bot header, linked departments on the Team map, what a Lead sees there, department defaults, and thread owners", async () => {
    // 1. Chat header on a department-shared bot names the department (Gap 1).
    await app!.evaluate(`document.querySelector('[data-sidebar-bot-row="${sales[0]!.id}"]').click(); true`);
    await app!.until(`document.body.innerText.includes("Sales and admins can see")`);
    expect(await app!.evaluate<string>(`document.querySelector('[data-chathead-privacy="shared"]')?.getAttribute("title") ?? ""`)).toContain("Sales and admins can see");

    // 2. Inter-department coordination link between Sales and Support renders on the Team map (Item 5 & Gap 3).
    expect((await team.as(olive, "PUT", "/api/sidebar-sections/coordination", {
      enabled: true,
      mode: "chiefs",
      links: [["Sales", "Support"]],
    })).status).toBe(200);

    const openTeamMap = async (client: NonNullable<typeof app>) => {
      const openedDirect = await client.evaluate<boolean>(`(() => {
        const direct = document.querySelector('[data-tour="team-tools"]');
        if (direct) { direct.click(); return true; }
        document.querySelector('[data-sidebar-account]')?.click();
        return false;
      })()`);
      if (!openedDirect) {
        await client.until(`[...document.querySelectorAll("button, [role='menuitem']")].some((el) => el.textContent?.trim() === "Team map")`);
        await client.evaluate(`[...document.querySelectorAll("button, [role='menuitem']")].find((el) => el.textContent?.trim() === "Team map")?.click(); true`);
      }
      await client.until(`document.querySelector('[data-team-canvas]') && document.querySelector('[data-team-key="Sales"]')`);
    };

    // Admin (Olive) sees Team map, linked Sales <-> Support line, and coordination button.
    await openTeamMap(app!);
    await app!.until(`document.querySelector('[data-dept-link="Sales:Support"]')`);
    expect(await app!.evaluate<string>(`document.querySelector('[data-dept-links]')?.textContent ?? ""`)).toContain("Chiefs linked");
    await app!.browser("screenshot", join(SHOTS, "05-team-map-admin-1440-midnight.png"));

    // Lead (Mira) opens the Team map: sees Sales & Support + their link line, manages Sales (People & New bot defaults),
    // sees NO admin-only Rename/Delete on Sales, and sees NO management menu on Support.
    await openTeamMap(hers!);
    await hers!.until(`document.querySelector('[data-dept-link="Sales:Support"]')`);
    expect(await hers!.evaluate<boolean>(`Boolean(document.querySelector('[data-team-key="Support"] details > summary'))`), "Lead cannot manage Support").toBe(false);
    await hers!.evaluate(`document.querySelector('[data-team-key="Sales"] details > summary').click(); true`);
    await hers!.until(`document.querySelector('[data-team-key="Sales"] details[open]')`);
    const salesMenu = await hers!.evaluate<string[]>(`[...document.querySelectorAll('[data-team-key="Sales"] details button')].map((b) => b.textContent.trim())`);
    expect(salesMenu).toContain("Manage people");
    expect(salesMenu).toContain("New bot defaults");
    expect(salesMenu).not.toContain("Rename");
    expect(salesMenu).not.toContain("Delete");
    await hers!.browser("screenshot", join(SHOTS, "06-team-map-lead-1440-midnight.png"));

    // 3. Lead saves New bot defaults for Sales via the real UI dialog, and a new Sales bot inherits them (Item 6).
    await hers!.evaluate(`[...document.querySelectorAll('[data-team-key="Sales"] details button')].find((b) => b.textContent.trim() === "New bot defaults").click(); true`);
    await hers!.until(`document.querySelector('[data-department-defaults-dialog="Sales"]')`);
    await hers!.evaluate(`(() => {
      const dialog = document.querySelector('[data-department-defaults-dialog="Sales"]');
      const select = dialog.querySelector("select");
      const setSelect = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setSelect.call(select, "auto");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const area = dialog.querySelector("textarea");
      const setArea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setArea.call(area, "Always quote in euros.");
      area.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await hers!.evaluate(`document.querySelector('[data-department-defaults-save]').click(); true`);
    await hers!.until(`!document.querySelector('[data-department-defaults-dialog="Sales"]')`);
    // Leo (not a Lead) cannot change department defaults; Mira cannot change Support defaults.
    expect((await team.as(leo, "PUT", "/api/sidebar-sections/defaults?section=Sales", { approvalMode: "ask" })).status).toBe(404);
    expect((await team.as(mira, "PUT", "/api/sidebar-sections/defaults?section=Support", { approvalMode: "ask" })).status).toBe(404);
    const dealDesk = await team.as(olive, "POST", "/api/bots", { name: "DealDesk", section: "Sales" });
    expect(dealDesk.status, JSON.stringify(dealDesk.body)).toBe(201);
    expect((dealDesk.body.bot as { approvalMode?: string; soul?: string }).approvalMode).toBe("auto");
    expect((dealDesk.body.bot as { soul?: string }).soul).toContain("Always quote in euros.");

    // 4. Thread owner and @person without waking a bot in the Sales room (Item 4).
    const opened = await team.as(mira, "POST", "/api/groups/default", { kind: "department", section: "Sales" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const salesRoom = opened.body.group as { id: string; threadId: string };
    const setOwner = await team.as(mira, "PATCH", `/api/groups/${salesRoom.id}/tasks/${salesRoom.threadId}`, { owner: { id: MIRA.email } });
    expect(setOwner.status, JSON.stringify(setOwner.body)).toBe(200);
    expect((setOwner.body.task as { owner?: { email?: string } }).owner?.email).toBe(MIRA.email);
    const humanOnly = await team.as(mira, "POST", `/api/groups/${salesRoom.id}/messages`, {
      text: "@Leo quick check before we bring in a bot?",
      threadId: salesRoom.threadId,
    });
    expect(humanOnly.status, JSON.stringify(humanOnly.body)).toBe(202);
    expect((humanOnly.body as { targets?: unknown[] }).targets).toBeUndefined();
  }, hostTimeout(300_000));
});
