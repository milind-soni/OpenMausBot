// Who a Team Cloud line reaches, in the real app in headless Chrome: "Everyone" is everyone's (people alone until a bot
// everyone sees joins), a tagged line says whom it reached and who can't see the thread, an Inbox answer to a mention
// lands in its thread, owners and starters hear of ownership and a close, a refused hand-off shows as its own chip, a
// Chief reaches its own department under coordination, and the Inbox lists open threads as Read with owners and work.
// Run with OMB_UI_E2E=1; OMB_TEAM_REACH_SHOTS=DIR keeps the screenshots.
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
if (!enabled) console.info("skipping the team reach UI e2e: set OMB_UI_E2E=1");

const SHOTS = process.env.OMB_TEAM_REACH_SHOTS || join(REPO_ROOT, ".omb-scratch", "team-reach");
const OLIVE = { email: "olive.hartmann@acme.test", role: "owner" as const };
const MIRA = { email: "mira.castellanos@acme.test", role: "member" as const, name: "Mira Castellanos" };
const THEO = { email: "theo.brandt@acme.test", role: "member" as const, name: "Theo Brandt" };
const PRIYA = { email: "priya.nair@acme.test", role: "member" as const, name: "Priya Nair" };
const SAM = { email: "sam.okoye@acme.test", role: "member" as const, name: "Sam Okoye" };
const DISMISS = `(() => { [...document.querySelectorAll('[role="dialog"] button, dialog button')].find((button) => button.textContent.trim() === "Not now")?.click(); return true; })()`;

type Bot = { id: string; name: string; threadId: string };
type Room = { id: string; threadId: string; memberIds: string[]; audienceFloor?: unknown; tasks?: Array<{ threadId: string; title: string; owner?: { name: string } }> };
type Line = { id: string; role: string; kind: string; text?: string; sender?: { name: string }; reach?: { people: string[]; bots: string[]; unseen: string[] }; handoffRefused?: { name: string } };
type InboxRow = { id: string; text: string; reason?: string; replyIn?: string; replyPrivate?: true; origin?: { threadId: string } };

let fx: CloudSendFixture, team: CloudTeamFixture;
let tools: { binary: string; chrome: string | null };
let olive = "", mira = "", theo = "", priya = "", sam = "";
const bots: Record<string, Bot> = {};
let everyone: Room, marketing: Room;
let launchThread = "", heroThread = "";

const lines = async (token: string, threadId: string) => (await team.as(token, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Line[];
const roomsOf = async (token: string) => (await team.as(token, "GET", "/api/bots?messages=0")).body.groups as Room[];
const inbox = async (token: string) => ((await team.as(token, "GET", "/api/inbox")).body as { botId: string; threadId: string; rows: InboxRow[] });
const post = async (token: string, room: Room, text: string, threadId?: string) => {
  const said = await team.as(token, "POST", `/api/groups/${room.id}/messages`, { text, ...(threadId ? { threadId } : {}) });
  expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);
  return said.body as { threadId: string; message: { id: string } };
};
const newThread = async (token: string, room: Room) => {
  const made = await team.as(token, "POST", `/api/groups/${room.id}/tasks`, {});
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  return (made.body.task as { threadId: string }).threadId;
};
const internal = async (botId: string, threadId: string, path: string, body: unknown) => {
  const capability = await team.capability(botId, threadId);
  const answer = await fetch(`${team.base}/api/internal/${path}`, { method: "POST", headers: { authorization: `Bearer ${capability}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: answer.status, text: await answer.text() };
};

async function openApp(token: string, session: string) {
  const preview = await mountPreview({ info: { url: team.base } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html", title: "Team reach",
    logLevel: "warn", proxyHeaders: { ...fx.edge, authorization: `Bearer ${token}` } });
  // agent-browser 0.37 refuses a socket path over 103 bytes, and it lives under this home.
  const home = join(fx.root, `b-${session}`);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const socketDir = process.env.AGENT_BROWSER_SOCKET_DIR || (process.platform === "win32" ? undefined : `/tmp/omb-reach-${process.pid}-${session}`);
  if (socketDir) mkdirSync(socketDir, { recursive: true });
  const env = { ...sessionEnv({ home, session, chrome: tools.chrome }), ...(socketDir ? { AGENT_BROWSER_SOCKET_DIR: socketDir } : {}) };
  const browser = (...args: string[]) => agentBrowser(tools.binary, env, args, 120_000);
  await browser("set", "viewport", "1440", "900");
  // A loaded machine can time out one open: try twice more before failing.
  const open = async (url: string, tries = 3): Promise<void> => { try { await browser("open", url); } catch (error) { if (tries <= 1) throw error; await open(url, tries - 1); } };
  const evaluate = async <T>(js: string) => (await browser("eval", js)).result as T;
  await open(new URL("/package.json", preview.previewUrl).href);
  await evaluate(`(() => { for (const notice of ${JSON.stringify(NOTICES)}) localStorage.setItem(notice, "1"); return true; })()`);
  await open(preview.previewUrl);
  const until = (js: string, timeout = 60_000) => expect.poll(() => evaluate<boolean>(`Boolean(${js})`), { timeout, interval: 400 }).toBe(true).catch(async (cause: unknown) => {
    await browser("screenshot", join(SHOTS, `failed-${session}.png`)).catch(() => {});
    throw new Error(`${js} never held`, { cause });
  });
  const skin = async (name: string) => {
    await evaluate(`document.documentElement.dataset.skin = ${JSON.stringify(name)}; true`);
    await new Promise((resolve) => setTimeout(resolve, 700));
  };
  /** The room on the Team side, its feed showing this thread: the side switch can land on Just me after the app settles. */
  const openRoom = (groupId: string, threadId: string) => until(`(document.querySelector('[data-team-side-option="team"]')?.click(),
    document.querySelector('[data-feed-thread="${threadId}"]') || void document.querySelector('[data-sidebar-group-row="${groupId}"]')?.click())`);
  const click = (selector: string) => evaluate(`(() => { const one = document.querySelector(${JSON.stringify(selector)}); one?.scrollIntoView({ block: 'center' }); one?.click(); return Boolean(one); })()`);
  return {
    evaluate, until, browser, click, openRoom,
    async ready() {
      await until(`${DISMISS} && (document.querySelector('[data-team-side-option="team"]')?.click(), document.querySelector('[data-sidebar-group-row="${everyone.id}"]'))`);
      for (const label of ["Skip setup", "Hide setup"]) {
        await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})?.click(); true`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await evaluate(DISMISS);
    },
    /** Midnight at 1440, and Daylight too when asked. */
    async pictures(name: string, daylight = false) {
      await skin("midnight");
      await browser("screenshot", join(SHOTS, `${name}-1440-midnight.png`));
      if (!daylight) return;
      await skin("daylight");
      await browser("screenshot", join(SHOTS, `${name}-1440-daylight.png`));
      await skin("midnight");
    },
    async close() {
      await browser("close").catch(() => {});
      await preview.close();
    },
  };
}

(enabled ? describe : describe.skip)("whom a line reaches on a Team Cloud, in the real app", () => {
  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    tools = await ensureUiBrowser(process.env);
    // Nothing on the board is taken while this runs: its quiet minutes after a start last hours here.
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-reach-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-reach-ui", name: "Acme", env: { OMB_BOARD_TIME_SCALE: "1000" } } });
    team = fx.team!;
    olive = (await team.pair(OLIVE)).token!;
    mira = (await team.pair(MIRA)).token!;
    theo = (await team.pair(THEO)).token!;
    priya = (await team.pair(PRIYA)).token!;
    sam = (await team.pair(SAM)).token!;
    const onboarding = { completedAt: new Date().toISOString(), version: WELCOME_VERSION, hintsSeen: [...TOUR_STEPS.map((step) => step.id), ...SPOTLIGHTS, "cloud-welcome-done", "cloud-setup-hidden"] };
    expect((await team.as(olive, "PATCH", "/api/config", { onboarding, language: "en", features: { teamLayout: false } })).status).toBe(200);
    for (const token of [olive, mira, theo, priya, sam]) await team.as(token, "PUT", "/api/me/welcome", { welcomed: true });
    const bot = async (name: string, open = false) => {
      const made = await team.as(olive, "POST", "/api/bots", { name, ...(open ? { visibility: "everyone" } : {}) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      bots[name] = made.body.bot as Bot;
    };
    for (const name of ["Forge", "Pixel", "Echo", "Quill"]) await bot(name);
    for (const [name, botNames, list] of [
      ["Engineering", ["Forge"], [THEO]], ["Design", ["Pixel"], [PRIYA]], ["Marketing", ["Echo", "Quill"], [{ ...MIRA, lead: true }]], ["Support", [], [SAM]],
    ] as const) {
      const made = await team.as(olive, "POST", "/api/sidebar-sections", { name, botIds: botNames.map((one) => bots[one]!.id) });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      const people = list.map((person) => ({ name: person.name, email: person.email, ...("lead" in person ? { lead: true } : {}) }));
      expect((await team.as(olive, "PUT", `/api/sidebar-sections/members?section=${name}`, { people })).status).toBe(200);
    }
  }, hostTimeout(300_000));

  afterAll(async () => {
    await fx?.close();
  }, hostTimeout(120_000));

  it("keeps Everyone everyone's: only the bots everyone sees, none of a department's own, and more as they come", async () => {
    const chief = ((await team.as(olive, "GET", "/api/bots")).body.bots as Array<Bot & { chiefOfStaff?: boolean }>).find((one) => one.chiefOfStaff)!;
    const opened = await team.as(olive, "POST", "/api/groups/default", { kind: "team" });
    expect([200, 201], JSON.stringify(opened.body)).toContain(opened.status);
    everyone = opened.body.group as Room;
    expect(everyone.memberIds, "the team's own Chief, never Marketing's or Design's bots").toEqual([chief.id]);
    expect(everyone.audienceFloor).toBeUndefined();
    expect((await roomsOf(sam)).map((room) => room.id)).toContain(everyone.id);
    const hello = await post(sam, everyone, "@Mira Castellanos is the launch still Friday?", everyone.threadId);
    await expect.poll(async () => (await inbox(mira)).rows.some((row) => row.origin?.threadId === everyone.threadId)).toBe(true);
    expect((await lines(sam, everyone.threadId)).find((line) => line.id === hello.message.id)?.reach).toEqual({ people: ["Mira Castellanos"], bots: [], unseen: [] });

    // Atlas, everyone's, filed in Engineering beside a bot only Engineering sees; Helper, everyone's, in Support.
    for (const [name, section] of [["Atlas", "Engineering"], ["Helper", "Support"]] as const) {
      const made = await team.as(olive, "POST", "/api/bots", { name, visibility: "everyone" });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      bots[name] = made.body.bot as Bot;
      expect((await team.as(olive, "PUT", `/api/sidebar-sections?section=${section}`, { addBotIds: [bots[name]!.id], removeBotIds: [] })).status).toBe(200);
    }
    const synced = await team.as(sam, "POST", "/api/groups/default", { kind: "team" });
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    expect((synced.body.group as Room).memberIds.sort()).toEqual([chief.id, bots.Atlas!.id, bots.Helper!.id].sort());
    expect((synced.body.group as Room).id).toBe(everyone.id);
    for (const token of [mira, theo, priya, sam]) expect((await roomsOf(token)).map((room) => room.id)).toContain(everyone.id);

    const app = await openApp(sam, "sam");
    try {
      await app.ready();
      await app.click(`[data-sidebar-group-row="${everyone.id}"]`);
      await app.until(`document.querySelector('[data-room-feed], [data-feed-thread]')`);
      await new Promise((resolve) => setTimeout(resolve, 800));
      await app.pictures("01-everyone-seen-by-sam", true);
    } finally { await app.close(); }
  }, hostTimeout(300_000));

  it("says under a tagged line whom it reached, which bots woke, and who can't see the thread", async () => {
    launchThread = await newThread(olive, everyone);
    await post(olive, everyone, "Team: we launch the new pricing page by Friday. @Mira Castellanos you own this end to end.", launchThread);
    const ask = await post(mira, everyone, "@Theo Brandt can Engineering build /pricing by Friday?", launchThread);
    await expect.poll(async () => (await lines(mira, launchThread)).find((line) => line.id === ask.message.id)?.reach).toEqual({ people: ["Theo Brandt"], bots: [], unseen: [] });

    const opened = await team.as(mira, "POST", "/api/groups/default", { kind: "department", section: "Marketing" });
    expect([200, 201], JSON.stringify(opened.body)).toContain(opened.status);
    marketing = opened.body.group as Room;
    expect((await team.as(sam, "POST", "/api/groups/default", { kind: "department", section: "Marketing" })).status, "only Marketing's people open its room").toBe(404);
    heroThread = await newThread(mira, marketing);
    const hero = await post(mira, marketing, "@Design can you make the hero visual for /pricing? @Priya Nair", heroThread);
    await expect.poll(async () => (await lines(mira, heroThread)).find((line) => line.id === hero.message.id)?.reach)
      .toEqual({ people: ["Priya Nair"], bots: [], unseen: ["Priya Nair", "Design"] });
    expect((await roomsOf(priya)).map((room) => room.id), "a tag never opens the room").not.toContain(marketing.id);

    const app = await openApp(mira, "mira-reach");
    try {
      await app.ready();
      await app.openRoom(marketing.id, heroThread);
      await app.click(`[data-feed-thread="${heroThread}"] button`);
      await app.until(`document.querySelector('[data-message-reach]')`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await app.pictures("02-reach-cant-see", true);
      await app.openRoom(everyone.id, launchThread);
      await app.click(`[data-feed-thread="${launchThread}"] button`);
      await app.until(`document.querySelectorAll('[data-message-reach]').length > 0`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await app.pictures("03-reach-reached");
    } finally { await app.close(); }
  }, hostTimeout(300_000));

  it("posts an Inbox answer to a mention in its thread, and the box says where it goes", async () => {
    const box = await inbox(theo);
    const row = box.rows.find((one) => one.origin?.threadId === launchThread && one.reason === "mentioned")!;
    expect(row, JSON.stringify(box.rows)).toBeTruthy();
    expect(row.replyIn).toBeTruthy();
    const app = await openApp(theo, "theo");
    try {
      await app.ready();
      await app.click("[data-sidebar-inbox]");
      await app.until(`document.querySelector('[data-inbox-row="${row.id}"]')`);
      await app.click(`[data-inbox-row="${row.id}"] button`);
      await app.until(`document.querySelector('[data-inbox-answer-kind="reply"] textarea')`);
      expect(await app.evaluate<string>(`document.querySelector('[data-inbox-answer-kind="reply"] textarea').placeholder`)).toBe(`Reply in ${row.replyIn}`);
      await app.pictures("04-inbox-answer-box", true);
      const answer = "Yes: Forge can have /pricing up Thursday evening.";
      const replied = await team.as(theo, "POST", `/api/bots/${box.botId}/messages`, { text: answer, threadId: box.threadId, replyToId: row.id, sendId: "theo-answer-0000000001" });
      expect(replied.status, JSON.stringify(replied.body)).toBeLessThan(300);
      await expect.poll(async () => (await lines(mira, launchThread)).some((line) => line.role === "user" && line.text === answer && line.sender?.name === THEO.name)).toBe(true);
      await app.click("[data-sidebar-inbox]");
      await app.openRoom(everyone.id, launchThread);
      await app.click(`[data-feed-thread="${launchThread}"] button`);
      await app.until(`document.body.innerText.includes(${JSON.stringify(answer)})`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await app.pictures("05-inbox-answer-in-thread");

      // Ownership: the new owner hears it; someone who can't see the thread can't own it.
      const owned = await team.as(olive, "PATCH", `/api/groups/${everyone.id}/tasks/${launchThread}`, { owner: { id: THEO.email, name: THEO.name, email: THEO.email } });
      expect(owned.status, JSON.stringify(owned.body)).toBe(200);
      await expect.poll(async () => (await inbox(theo)).rows.some((one) => one.text.startsWith("You own"))).toBe(true);
      const blind = await team.as(mira, "PATCH", `/api/groups/${marketing.id}/tasks/${heroThread}`, { owner: { id: PRIYA.email, name: PRIYA.name, email: PRIYA.email } });
      expect([blind.status, blind.body.error]).toEqual([400, expect.stringContaining("can't see this thread")]);
      const choices = await team.as(mira, "GET", `/api/groups/${marketing.id}/tasks/${heroThread}/owners`);
      expect((choices.body.people as Array<{ email: string }>).map((one) => one.email)).not.toContain(PRIYA.email);
      await app.click("[data-sidebar-inbox]");
      await app.until(`[...document.querySelectorAll('[data-inbox-row]')].some((one) => one.innerText.includes('You own'))`);
      await app.evaluate(`[...document.querySelectorAll('[data-inbox-row]')].find((one) => one.innerText.includes('You own')).querySelector('button').click(); true`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await app.pictures("06-owner-inbox-line");
    } finally { await app.close(); }
  }, hostTimeout(300_000));

  it("shows a refused hand-off as its own chip, and lets a Chief reach its own department under coordination", async () => {
    const refused = await internal(bots.Echo!.id, heroThread, "coordinate-bots", { botIds: [bots.Forge!.id], message: "Please build /pricing.", reply: "none" });
    expect(refused.status, refused.text).toBe(403);
    await expect.poll(async () => (await lines(mira, heroThread)).find((line) => line.handoffRefused)?.handoffRefused?.name).toBe("Forge");
    expect((await team.as(olive, "PUT", "/api/sidebar-sections/coordination", { enabled: true, mode: "all" })).status).toBe(200);
    const crowned = await team.as(olive, "PATCH", `/api/bots/${bots.Atlas!.id}`, { chiefOfStaff: true });
    expect(crowned.status, JSON.stringify(crowned.body)).toBe(200);
    const reached = await internal(bots.Atlas!.id, bots.Atlas!.threadId, "coordinate-bots", { botIds: [bots.Forge!.id], message: "Build /pricing from Quill's copy.", reply: "none" });
    expect(reached.status, reached.text).toBeLessThan(300);
    expect((await lines(olive, bots.Atlas!.threadId)).some((line) => line.handoffRefused), "no chip for a hand-off that went").toBe(false);

    const app = await openApp(mira, "mira-chip");
    try {
      await app.ready();
      await app.openRoom(marketing.id, heroThread);
      await app.click(`[data-feed-thread="${heroThread}"] button`);
      await app.until(`document.querySelector('[data-handoff-refused]')`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await app.pictures("07-refused-handoff-chip");
    } finally { await app.close(); }
  }, hostTimeout(300_000));

  it("files open threads under Read with their owners and work, and tells the starter and owner of a close", async () => {
    const added = await internal(bots.Atlas!.id, launchThread, "board/add", { items: [
      { key: "build", title: "Build the page", brief: "Build /pricing from the copy.", for: "Engineering" },
      { key: "ship", title: "Ship the pricing page", brief: "Ship it Friday morning.", for: THEO.name },
    ] });
    expect(added.status, added.text).toBe(201);
    const items = (await team.as(mira, "GET", "/api/board")).body.items as Array<{ threadId: string; title: string; forDepartment?: string; forPerson?: { name: string }; state: string }>;
    expect(items.map((item) => [item.title, item.forDepartment ?? item.forPerson?.name, item.state])).toEqual([
      ["Build the page", "Engineering", "ready"], ["Ship the pricing page", THEO.name, "ready"],
    ]);
    await expect.poll(async () => (await inbox(theo)).rows.some((row) => row.text.includes("is yours"))).toBe(true);

    const app = await openApp(mira, "mira-inbox");
    try {
      await app.ready();
      // Mira reads the launch thread, so it is listed as read, owner and all.
      await app.openRoom(everyone.id, launchThread);
      await app.click(`[data-feed-thread="${launchThread}"] button`);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await app.click("[data-sidebar-inbox]");
      await app.until(`document.querySelector('[data-inbox-earlier-toggle]')`);
      await app.click('[data-inbox-earlier-toggle][aria-expanded="false"]');
      await app.until(`document.querySelector('[data-inbox-finished]') && document.querySelector('[data-inbox-panel]').innerText.includes('Needs Theo Brandt')`);
      const text = await app.evaluate<string>(`document.querySelector('[data-inbox-panel]').innerText`);
      expect(text).toContain("Owner: Theo Brandt");
      expect(text).toContain("Needs Engineering");
      expect(await app.evaluate<string>(`document.querySelector('[data-inbox-finished]').getAttribute('aria-label')`)).toBe("Read");
      await app.pictures("08-inbox-read-owner-work", true);
    } finally { await app.close(); }

    // Closing the launch thread tells Olive, who started it, and Theo, who owns it; never Mira, who closed it.
    const before = (await inbox(mira)).rows.length;
    const closed = await team.as(mira, "PATCH", `/api/groups/${everyone.id}/tasks/${launchThread}`, { closed: true });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    for (const token of [olive, theo]) await expect.poll(async () => (await inbox(token)).rows.some((row) => row.text.includes("closed"))).toBe(true);
    expect((await inbox(mira)).rows.length).toBe(before);

    // Theo closes his piece's thread: the piece is done.
    const ship = items.find((item) => item.forPerson)!;
    expect((await team.as(theo, "PATCH", `/api/groups/${everyone.id}/tasks/${ship.threadId}`, { closed: true })).status).toBe(200);
    await expect.poll(async () => ((await team.as(theo, "GET", "/api/board")).body.items as typeof items).find((item) => item.threadId === ship.threadId)?.state).toBe("done");

    // Helper stops being everyone's: it leaves Everyone, which stays everyone's.
    expect((await team.as(olive, "PUT", `/api/bots/${bots.Helper!.id}/access`, { everyone: "none", people: {} })).status).toBe(200);
    await expect.poll(async () => (await roomsOf(olive)).find((room) => room.id === everyone.id)?.memberIds.includes(bots.Helper!.id)).toBe(false);
    expect((await roomsOf(olive)).find((room) => room.id === everyone.id)?.audienceFloor).toBeUndefined();
    expect((await roomsOf(sam)).map((room) => room.id)).toContain(everyone.id);
  }, hostTimeout(300_000));
});
