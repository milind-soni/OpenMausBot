import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { announcementRoutes } from "../routes/announcements.ts";
import { ANNOUNCEMENTS_DISABLE_ENV, REMOTE_FILE_TTL_MS } from "./remote-file.ts";
import { BUNDLED_PROMPTS_FLAG, parsePromptsFlag, PROMPT_NAMES, PROMPTS_FILE, PROMPTS_URL, PromptsFlagStore, UPGRADE_PROMPTS_ENV, type PromptsFlag } from "./prompts.ts";

const NOW = Date.parse("2026-12-09T10:00:00Z");
const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const dataDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-prompts-")); scratch.push(dir); return dir; };
const answer = (body: unknown, init: ResponseInit = { status: 200 }) => new Response(JSON.stringify(body), init);
const ON = { upgradeCards: true, cloudPopup: true };

function subject(options: { fetch?: typeof fetch; dir?: string; env?: NodeJS.ProcessEnv; bundled?: PromptsFlag } = {}) {
  let time = NOW;
  const store = new PromptsFlagStore({ dataDir: options.dir ?? dataDir(), bundled: options.bundled ?? { updatedAt: "2026-12-01T00:00:00Z", off: [] }, now: () => time, log: vi.fn(), env: options.env ?? {}, fetch: options.fetch ?? vi.fn(async () => answer({}, { status: 500 })) });
  return { store, advance: (ms: number) => { time += ms; } };
}

describe("the upgrade prompts' switch", () => {
  it("ships with what the repository's file says, whichever prompts it has off, and with none off both are on", () => {
    expect(JSON.parse(readFileSync(join(process.cwd(), PROMPTS_FILE), "utf8"))).toEqual(BUNDLED_PROMPTS_FLAG);
    const { off } = BUNDLED_PROMPTS_FLAG;
    expect(subject({ bundled: BUNDLED_PROMPTS_FLAG }).store.switches()).toEqual({ upgradeCards: !off.includes("upgrade-cards"), cloudPopup: !off.includes("cloud-popup") });
    expect(subject().store.switches()).toEqual(ON);
    expect(PROMPTS_URL).toBe("https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/announcements/prompts.json");
  });

  it("the published file turns a prompt off on a running server, by name, and back on", async () => {
    let published: unknown = { updatedAt: "2026-12-09T09:00:00Z", off: ["upgrade-cards"] };
    const fetchMock = vi.fn(async () => answer(published));
    const { store, advance } = subject({ fetch: fetchMock as never });
    expect(store.switches()).toEqual(ON);
    await store.ready();
    expect(fetchMock).toHaveBeenCalledWith(PROMPTS_URL, expect.objectContaining({ credentials: "omit", redirect: "error" }));
    expect(store.switches()).toEqual({ upgradeCards: false, cloudPopup: true });
    published = { updatedAt: "2026-12-09T09:30:00Z", off: ["cloud-popup", "upgrade-cards"] };
    await store.ready();
    expect(store.switches(), "within the hour it keeps the copy it has").toEqual({ upgradeCards: false, cloudPopup: true });
    advance(REMOTE_FILE_TTL_MS + 1);
    await store.refresh();
    expect(store.switches()).toEqual({ upgradeCards: false, cloudPopup: false });
    published = { updatedAt: "2026-12-09T12:00:00Z", off: [] };
    advance(REMOTE_FILE_TTL_MS + 1);
    await store.refresh();
    expect(store.switches()).toEqual(ON);
  });

  it("a page's ask waits for a copy past its hour, so a prompt switched off on main stops at that ask, not the one after", async () => {
    let published: unknown = { updatedAt: "2026-12-09T09:00:00Z", off: [] };
    const fetchMock = vi.fn(async () => answer(published));
    const { store, advance } = subject({ fetch: fetchMock as never });
    await store.ready();
    expect(store.switches()).toEqual(ON);
    published = { updatedAt: "2026-12-09T11:00:00Z", off: ["upgrade-cards", "cloud-popup"] };
    advance(REMOTE_FILE_TTL_MS + 1);
    await store.ready();
    expect(store.switches(), "the very ask that found it stale").toEqual({ upgradeCards: false, cloudPopup: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails open: a file that can't be fetched, or answers slowly, leaves the copy it has, and the ask is not held up for long", async () => {
    const never = vi.fn(() => new Promise<Response>(() => {}));
    const slow = subject({ fetch: never as never });
    const asked = slow.store.ready(5);
    await expect(Promise.race([asked.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("held"), 2_000))])).resolves.toBe("answered");
    expect(slow.store.switches()).toEqual(ON);
    const down = subject({ fetch: vi.fn(async () => { throw new Error("offline"); }) as never });
    await down.store.ready(); down.advance(REMOTE_FILE_TTL_MS + 1); await down.store.ready();
    expect(down.store.switches(), "bundled on, so the prompts stay on").toEqual(ON);
  });

  it("keeps the last good copy across a restart and a failed download, and never takes an older one", async () => {
    const dir = dataDir();
    const first = subject({ dir, fetch: vi.fn(async () => answer({ updatedAt: "2026-12-09T09:00:00Z", off: ["cloud-popup"] })) as never });
    await first.store.ready();
    const offline = subject({ dir, fetch: vi.fn(async () => { throw new Error("offline"); }) as never });
    expect(offline.store.switches()).toEqual({ upgradeCards: true, cloudPopup: false });
    const stale = subject({ dir, fetch: vi.fn(async () => answer({ updatedAt: "2026-11-01T00:00:00Z", off: [] })) as never });
    await stale.store.refresh({ force: true });
    expect(stale.store.switches(), "a stale copy from a cache can't turn it back on").toEqual({ upgradeCards: true, cloudPopup: false });
  });

  it("an operator turns them all off in the environment, and announcements switched off stops them too, without a download", async () => {
    for (const env of [{ [UPGRADE_PROMPTS_ENV]: "off" }, { [UPGRADE_PROMPTS_ENV]: " OFF " }, { [ANNOUNCEMENTS_DISABLE_ENV]: "1" }]) {
      expect(subject({ env }).store.switches(), JSON.stringify(env)).toEqual({ upgradeCards: false, cloudPopup: false });
    }
    const fetchMock = vi.fn();
    const { store } = subject({ env: { [ANNOUNCEMENTS_DISABLE_ENV]: "1" }, fetch: fetchMock as never });
    await store.ready();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(subject({ env: { [UPGRADE_PROMPTS_ENV]: "on" } }).store.switches(), "any other value changes nothing").toEqual(ON);
  });

  it("reads only what it knows: unknown names are skipped, a broken file is refused", () => {
    expect(parsePromptsFlag({ updatedAt: "2026-12-09T00:00:00Z", off: ["cloud-popup", "cloud-popup", "something-new", 7], later: true }))
      .toEqual({ ok: true, value: { updatedAt: "2026-12-09T00:00:00Z", off: ["cloud-popup"] }, skipped: ['off entry "something-new"', "off entry 7"] });
    for (const broken of [null, [], "off", { off: [] }, { updatedAt: "soon", off: [] }, { updatedAt: "2026-12-09T00:00:00Z" }, { updatedAt: "2026-12-09T00:00:00Z", off: "cloud-popup" }]) {
      expect(parsePromptsFlag(broken).ok, JSON.stringify(broken)).toBe(false);
    }
    expect(PROMPT_NAMES).toEqual(["upgrade-cards", "cloud-popup"]);
  });
});

it("GET /api/announcements carries the switches to every page, and says nothing of them with announcements off", async () => {
  const ask = async () => {
    let body: any;
    await announcementRoutes({ res: {}, path: "/api/announcements", method: "GET", json: (_res: unknown, _status: number, value: unknown) => { body = value; } } as never);
    return body;
  };
  expect((await ask()).prompts, "the suite switches announcements off for every server").toBeUndefined();
  vi.stubEnv(ANNOUNCEMENTS_DISABLE_ENV, "0"); vi.stubEnv("OMB_THREAD_ROWS", "off"); vi.stubEnv(UPGRADE_PROMPTS_ENV, "off");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  try {
    expect((await ask()).prompts).toEqual({ upgradeCards: false, cloudPopup: false });
    vi.stubEnv(UPGRADE_PROMPTS_ENV, "");
    const { off } = BUNDLED_PROMPTS_FLAG;
    expect((await ask()).prompts).toEqual({ upgradeCards: !off.includes("upgrade-cards"), cloudPopup: !off.includes("cloud-popup") });
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});
