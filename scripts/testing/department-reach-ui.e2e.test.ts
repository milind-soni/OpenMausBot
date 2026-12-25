// How departments reach each other, in the real app in headless Chrome on a fresh Team Cloud: it starts with Only through
// Chiefs, the Team map links the departments through their Chiefs, the Coordination dialog is one choice saved at once,
// a specialist's overview names the Chief it goes through, and a floor from the team's admin portal shows in the dialog.
// Run with OMB_UI_E2E=1; OMB_DEPARTMENT_REACH_SHOTS=DIR keeps the screenshots.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { WELCOME_VERSION } from "../../electron/onboarding-record.mjs";
import { teamPolicyFingerprint } from "../../server/cloud-team-policy.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { SPOTLIGHTS } from "../../src/lib/first-conversation.ts";
import { TOUR_STEPS } from "../../src/lib/guided-tour.ts";
import { NOTICES } from "../../src/lib/notices.ts";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "./cloud-send-fixture.ts";
import { agentBrowser, ENABLE_ADVANCED_UI, ensureUiBrowser, sessionEnv } from "./control-omb-ui.ts";
import { mountPreview, REPO_ROOT } from "./preview-fixture.ts";

const enabled = process.env.OMB_UI_E2E === "1";
if (!enabled) console.info("skipping the department reach UI e2e: set OMB_UI_E2E=1");

const SHOTS = process.env.OMB_DEPARTMENT_REACH_SHOTS || join(REPO_ROOT, ".omb-scratch", "department-reach");
const OLIVE = { email: "olive.hartmann@acme.test", role: "owner" as const };
const DISMISS = `(() => { [...document.querySelectorAll('[role="dialog"] button, dialog button')].find((button) => button.textContent.trim() === "Not now")?.click(); return true; })()`;
const DIALOG = `document.querySelector('[role="dialog"][aria-labelledby="inter-dept-title"]')`;
const RADIOS = `[...${DIALOG}.querySelectorAll('[role="radio"]')]`;

type Bot = { id: string; name: string; section?: string; chiefOfStaff?: boolean; createdBy?: string; reportsTo?: string; managedSections?: string[] };

let fx: CloudSendFixture, team: CloudTeamFixture, adminServer: Server;
/** A stand-in for the team's admin portal: the signed rules it answers, and what the Cloud last reported. */
const portal = { answer: { policy: null } as unknown, loaded: null as string | null };
let tools: { binary: string; chrome: string | null };
let olive = "";
const made: Record<"atlas" | "scout" | "sage" | "finder", Bot> = {} as never;

const reachNow = async () => ((await team.as(olive, "GET", "/api/sidebar-sections/meta")).body.coordination as { reach?: string }).reach;

async function openApp(token: string, session = "r0") {
  const preview = await mountPreview({ info: { url: team.base } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html", title: "Department reach",
    logLevel: "warn", proxyHeaders: { ...fx.edge, authorization: `Bearer ${token}` } });
  // agent-browser 0.37 refuses a socket path over 103 bytes, and it lives under this home.
  const home = join(fx.root, `b-${session}`);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const socketDir = process.env.AGENT_BROWSER_SOCKET_DIR || (process.platform === "win32" ? undefined : `/tmp/omb-reach-${process.pid}-${session}`);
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
      await until(`${DISMISS} && (document.querySelector('[data-team-side-option="team"]')?.click(), document.querySelector('[data-section="Engineering"]'))`);
      for (const label of ["Skip setup", "Hide setup"]) {
        await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})?.click(); true`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await evaluate(DISMISS);
    },
    /** Midnight and Daylight at 1440, ending on Midnight. */
    async pictures(name: string) {
      for (const one of ["midnight", "daylight"]) {
        await skin(one);
        await browser("screenshot", join(SHOTS, `${name}-1440-${one}.png`));
      }
      await skin("midnight");
    },
    async close() {
      await browser("close").catch(() => {});
      await preview.close();
    },
  };
}

(enabled ? describe : describe.skip)("how departments reach each other, in the real app on a fresh Team Cloud", () => {
  let app: Awaited<ReturnType<typeof openApp>> | null = null;
  let firstReach: string | undefined;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    tools = await ensureUiBrowser(process.env);
    adminServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        portal.loaded = (JSON.parse(body || "{}") as { loaded?: { fingerprint: string } | null }).loaded?.fingerprint ?? null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(portal.answer));
      });
    });
    await new Promise<void>((resolve) => adminServer.listen(0, "127.0.0.1", resolve));
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-reach-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-reach-ui", name: "Acme",
      env: { FIXTURE_ADMIN_STAND_IN: `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}` } } });
    team = fx.team!;
    olive = (await team.pair(OLIVE)).token!;
    firstReach = await reachNow();
    const onboarding = { completedAt: new Date().toISOString(), version: WELCOME_VERSION, hintsSeen: [...TOUR_STEPS.map((step) => step.id), ...SPOTLIGHTS, "cloud-welcome-done", "cloud-setup-hidden"] };
    expect((await team.as(olive, "PATCH", "/api/config", { onboarding, language: "en", features: { teamLayout: false } })).status).toBe(200);
    await team.as(olive, "PUT", "/api/me/welcome", { welcomed: true });

    // A department's Chief is one nobody owns, and every bot a member makes on a Team Cloud is that member's: the team's
    // own Chief sets the departments up, as it does when asked to.
    const listed = async () => (await team.as(olive, "GET", "/api/bots?messages=0")).body.bots as Array<Bot & { threadId: string }>;
    const seedling = (await listed()).find((one) => one.chiefOfStaff)!;
    expect((await team.as(olive, "PATCH", `/api/bots/${seedling.id}`, { approvalMode: "ask" })).status).toBe(200);
    const turn = await team.capability(seedling.id, seedling.threadId);
    const internal = async (method: string, route: string, body?: unknown) => {
      const answer = await fetch(`${team.base}${route}`, { method, headers: { authorization: `Bearer ${turn}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: answer.status, body: await answer.json() as any };
    };
    const modelSelection = (seedling as unknown as { modelSelection: { instanceId: string; model: string } }).modelSelection;
    expect(modelSelection?.model, JSON.stringify(seedling)).toBeTruthy();
    const create = (name: string, section: string, title: string, chief = false) => ({ action: "create", key: name, fields: {
      name, title, section, modelSelection, soul: `Own ${section.toLowerCase()} work and say what you found.`, ...(chief ? { chiefOfStaff: true } : {}) } });
    const setup = await internal("POST", "/api/internal/team-setup-requests", { plan: { reason: "Set up Engineering and Research", newTeams: ["Engineering", "Research"], operations: [
      create("Atlas", "Engineering", "Engineering Chief of Staff", true), create("Scout", "Engineering", "Engineer"),
      create("Sage", "Research", "Research Chief of Staff", true), create("Finder", "Research", "Researcher"),
    ] } });
    expect(setup.status, JSON.stringify(setup.body)).toBe(201);
    expect(setup.body.state, JSON.stringify(setup.body)).toBe("applied");
    const now = await listed();
    for (const name of ["Atlas", "Scout", "Sage", "Finder"] as const) made[name.toLowerCase() as keyof typeof made] = now.find((one) => one.name === name)!;
  }, hostTimeout(300_000));

  afterAll(async () => {
    await app?.close().catch(() => {});
    await fx?.close();
    await new Promise((resolve) => adminServer?.close(resolve));
  }, hostTimeout(120_000));

  it("starts a fresh Team Cloud with Only through Chiefs, and keeps it once departments exist", async () => {
    expect(firstReach, "stamped at first start, before any department").toBe("chiefs");
    expect(await reachNow()).toBe("chiefs");
  }, hostTimeout(60_000));

  it("makes Atlas and Sage their departments' Chiefs, and Scout goes through Atlas", async () => {
    const ours = Object.values(made).map((one) => ({ name: one.name, section: one.section, chief: Boolean(one.chiefOfStaff), owner: one.reportsTo ?? one.createdBy ?? null }));
    expect(ours.filter((one) => one.chief).map((one) => `${one.name}:${one.section}:${one.owner}`).sort(), JSON.stringify(ours)).toEqual(["Atlas:Engineering:null", "Sage:Research:null"]);
    const overview = (await team.as(olive, "GET", `/api/bots/${made.scout.id}/overview`)).body as { reaches?: string[] };
    expect(overview.reaches ?? [], `Scout's overview, with the bots as ${JSON.stringify(ours)}`).toContain("Works with its department; other departments through Atlas.");
  }, hostTimeout(60_000));

  it("links the departments through their Chiefs on the Team map, and the Coordination dialog is one choice saved at once", async () => {
    app = await openApp(olive);
    await app.ready();
    const opened = await app.evaluate<boolean>(`(() => {
      const direct = document.querySelector('[data-tour="team-tools"]');
      if (direct) { direct.click(); return true; }
      document.querySelector('[data-sidebar-account]')?.click();
      return false;
    })()`);
    if (!opened) {
      await app.until(`[...document.querySelectorAll("button, [role='menuitem']")].some((el) => el.textContent?.trim() === "Team map")`);
      await app.evaluate(`[...document.querySelectorAll("button, [role='menuitem']")].find((el) => el.textContent?.trim() === "Team map")?.click(); true`);
    }
    await app.until(`document.querySelector('[data-team-canvas]') && document.querySelector('[data-team-key="Engineering"]') && document.querySelector('[data-team-key="Research"]')`);
    await app.until(`document.querySelector('[data-dept-link-mode="chiefs"]')`);
    const link = await app.evaluate<string>(`document.querySelector('[data-dept-link-mode="chiefs"]').dataset.deptLink`);
    expect(link.split(":").sort()).toEqual(["Engineering", "Research"]);
    expect(await app.evaluate<string>(`document.querySelector('[data-dept-link-badge="${link}"]')?.textContent ?? ""`)).toContain("Chiefs linked");
    await new Promise((resolve) => setTimeout(resolve, 800));
    await app.pictures("01-team-map-chiefs");

    const opener = `[...document.querySelectorAll('main header button')].find((button) => button.textContent.trim().startsWith("Coordination"))`;
    expect(await app.evaluate<string>(`${opener}?.textContent.trim() ?? ""`)).toBe("Coordination · Only through Chiefs");
    await app.evaluate(`${opener}.click(); true`);
    await app.until(DIALOG);
    const checked = () => app!.evaluate<string[]>(`${RADIOS}.filter((radio) => radio.getAttribute('aria-checked') === 'true').map((radio) => radio.dataset.departmentReach)`);
    expect(await app.evaluate<string[]>(`${RADIOS}.map((radio) => radio.dataset.departmentReach + ':' + radio.querySelector('.font-medium').textContent.trim())`))
      .toEqual(["open:All bots", "chiefs:Only through Chiefs", "closed:Not at all", "coordinator:Chief coordinates"]);
    expect(await checked()).toEqual(["chiefs"]);
    expect(await app.evaluate<number>(`${DIALOG}.querySelectorAll('[role="switch"]').length`)).toBe(0);
    expect(await app.evaluate<string[]>(`[...${DIALOG}.querySelectorAll('button')].map((button) => button.textContent.trim())`)).not.toContain("Save");
    expect(await app.evaluate<string>(`${DIALOG}.querySelector('input[type="checkbox"]')?.closest('label')?.textContent ?? ""`)).toContain("Also between departments shared with different people");
    await app.pictures("02-departments-dialog");

    const shown = () => app!.evaluate<string>(`(() => { const dialog = ${DIALOG}; if (!dialog) return 'no dialog';
      return ${RADIOS}.map((radio) => radio.dataset.departmentReach + (radio.getAttribute('aria-checked') === 'true' ? '*' : '') + (radio.disabled ? '(busy)' : '')).join(' ')
        + (dialog.querySelector('[role="alert"]') ? ' alert: ' + dialog.querySelector('[role="alert"]').textContent : ''); })()`);
    const pick = async (reach: string) => {
      await app!.until(`!${DIALOG}.querySelector('[data-department-reach="${reach}"]').disabled`);
      await app!.evaluate(`${DIALOG}.querySelector('[data-department-reach="${reach}"]').click(); true`);
      await expect.poll(reachNow, { timeout: 20_000 }).toBe(reach);
      const settled = ["open", "chiefs", "closed"].map((one) => one === reach ? `${one}*` : one).join(" ");
      await expect.poll(shown, { timeout: 20_000, interval: 400 }).toBe(settled);
    };
    await pick("closed");
    expect(await checked()).toEqual(["closed"]);
    expect(await app.evaluate<boolean>(`${DIALOG}.querySelector('input[type="checkbox"]')?.disabled === true`), "no bridge while departments are closed").toBe(true);
    await app.pictures("03-departments-dialog-closed");
    await pick("chiefs");
    expect(await checked()).toEqual(["chiefs"]);
    await app.evaluate(`${DIALOG}.querySelector('button[aria-label="Close department dialog"]').click(); true`);
    await app.until(`!${DIALOG}`);
  }, hostTimeout(300_000));

  it("says on Scout's overview that it reaches other departments through Atlas", async () => {
    await app!.evaluate(ENABLE_ADVANCED_UI);
    await app!.until(`document.querySelector('[data-sidebar-bot-row="${made.scout.id}"]')`);
    await app!.evaluate(`document.querySelector('[data-sidebar-bot-row="${made.scout.id}"]').click(); true`);
    await app!.until(`document.querySelector('[aria-label="Open Scout\\'s profile"]')`);
    await app!.evaluate(`document.querySelector('[aria-label="Open Scout\\'s profile"]').click(); true`);
    await app!.until(`document.querySelector('[data-bot-settings-section="overview"] > button')`);
    await app!.evaluate(`(() => { const button = document.querySelector('[data-bot-settings-section="overview"] > button'); if (button.getAttribute('aria-expanded') !== 'true') button.click(); return true; })()`);
    const card = `[...document.querySelectorAll('[data-bot-settings-section="overview"] .rounded-xl')].find((one) => one.firstElementChild?.textContent.trim() === "Can reach")`;
    await app!.until(`${card}?.textContent.includes("Works with its department")`);
    await app!.evaluate(`${card}.scrollIntoView({ block: 'center' }); true`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await app!.pictures("04-scout-overview");
    expect(await app!.evaluate<string>(`${card}.innerText`)).toContain("Works with its department; other departments through Atlas.");
  }, hostTimeout(180_000));

  it("shows a floor the team's admin portal sets: the stricter choice picked, looser ones off, one line saying why", async () => {
    const document = { schema: 1, limits: { coordination: { reach: "closed" } } };
    const fingerprint = teamPolicyFingerprint(document);
    portal.answer = { policy: { version: 1, fingerprint, document } };
    expect((await team.signed("POST", "/api/cloud/team/policy-changed", {})).status).toBe(200);
    await expect.poll(() => portal.loaded, { timeout: 15_000, interval: 100 }).toBe(fingerprint);
    expect((await team.as(olive, "GET", "/api/sidebar-sections/meta")).body.ruleFloor).toBe("closed");
    await app!.close();
    app = await openApp(olive, "r1");
    await app.ready();
    const direct = await app.evaluate<boolean>(`(() => { const el = document.querySelector('[data-tour="team-tools"]'); if (el) { el.click(); return true; } document.querySelector('[data-sidebar-account]')?.click(); return false; })()`);
    if (!direct) {
      await app.until(`[...document.querySelectorAll("button, [role='menuitem']")].some((el) => el.textContent?.trim() === "Team map")`);
      await app.evaluate(`[...document.querySelectorAll("button, [role='menuitem']")].find((el) => el.textContent?.trim() === "Team map")?.click(); true`);
    }
    const opener = `[...document.querySelectorAll('main header button')].find((button) => button.textContent.trim().startsWith("Coordination"))`;
    await app.until(opener);
    expect(await app.evaluate<string>(`${opener}.textContent.trim()`)).toBe("Coordination · Not at all");
    await app.evaluate(`${opener}.click(); true`);
    await app.until(`${DIALOG}?.querySelector('[data-department-floor]')`);
    expect(await app.evaluate<string>(`${DIALOG}.querySelector('[data-department-floor]').textContent`)).toBe("Your admin portal turns off choices looser than Not at all.");
    expect(await app.evaluate<string[]>(`${RADIOS}.map((radio) => radio.dataset.departmentReach + (radio.getAttribute('aria-checked') === 'true' ? '*' : '') + (radio.disabled ? '(off)' : ''))`))
      .toEqual(["open(off)", "chiefs(off)", "closed*", "coordinator"]);
    await app.pictures("05-departments-dialog-floor");
  }, hostTimeout(240_000));
});
