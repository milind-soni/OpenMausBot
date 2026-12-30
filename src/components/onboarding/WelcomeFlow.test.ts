// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { introStaged, stageIntro } from "@/lib/default-bot";
import { setLocale } from "@/lib/i18n";
import { WHATS_NEW_COVERS, WHATS_NEW_NOTICE } from "@/lib/notices";
import { EMPTY_ONBOARDING, MET_CHIEF_HINT, WELCOME_VERSION } from "@/lib/onboarding";
import type { InstanceInfo } from "@/state/store";

const f = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn(), onDone: vi.fn(), track: vi.fn(),
  checks: [] as string[], check: (): Promise<object> => Promise.resolve({ ok: true }), usageData: vi.fn(), refreshInstances: vi.fn(async () => {}) }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: f.state, dispatch: f.dispatch, refreshInstances: f.refreshInstances, refreshModels: async () => {} }), api: f.api, ApiError: class extends Error {} }));
vi.mock("@/state/api", () => ({ api: f.api }));
vi.mock("@/lib/analytics", () => ({ track: f.track, setEmailGateDone: vi.fn(), emailGateDone: () => false, setAnalyticsEnabled: f.usageData }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));
vi.mock("@/components/EngineSetup", async (original) => {
  const { createElement: h } = await import("react");
  return { ...(await original<typeof import("@/components/EngineSetup")>()),
    EngineSetup: ({ instance }: { instance: InstanceInfo }) => h("div", { "data-engine-setup": instance.instanceId }) };
});
vi.mock("@/lib/default-bot", async (original) => ({ ...(await original<typeof import("@/lib/default-bot")>()), useViewerEmail: () => null }));
const { WelcomeFlow } = await import("./WelcomeFlow");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const claude = (ready: boolean, aiTest?: InstanceInfo["aiTest"]): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", install: { docsUrl: "https://example.test" },
  snapshot: { state: ready ? "available" : "unavailable", authenticated: ready }, models: { default: "m", options: [] }, ...(aiTest ? { aiTest } : {}),
});
const freeOpenCode: InstanceInfo = {
  instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", install: { docsUrl: "https://example.test" },
  snapshot: { state: "available", authenticated: true, freeFallback: true }, models: { default: "opencode/big-pickle", options: [] }, aiTest: "passed",
};
const notInstalledOpenCode = { ...freeOpenCode, snapshot: { state: "unavailable" }, aiTest: undefined,
  install: { docsUrl: "https://example.test", server: { standalone: { version: "1", downloadBytes: 1 } } } } as InstanceInfo;
const signIn = (): InstanceInfo => ({ ...claude(false), snapshot: { state: "available", authenticated: false }, authentication: { method: "paste-code" } } as InstanceInfo);
const maus = { id: "maus", threadId: "t", name: "MausBot", title: "", description: "", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "claude", model: "m" }, messages: [], defaultBot: {}, chiefOfStaff: true };
const whatsNew = [WHATS_NEW_NOTICE, ...WHATS_NEW_COVERS];

let host: HTMLDivElement, root: Root;
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const key = async (name: string) => {
  const screen = host.querySelector<HTMLElement>("[data-welcome]")!;
  await act(async () => { screen.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
};
const show = async (extra: Record<string, unknown> = {}) => {
  await act(async () => { root.render(createElement(WelcomeFlow, { onDone: f.onDone, ...extra })); });
};
const saved = () => f.api.mock.calls.filter(([path, init]) => path === "/api/config" && init?.method === "PUT").map(([, init]) => JSON.parse(init.body));
const completed = () => f.track.mock.calls.filter(([event]) => event === "onboarding_completed").map(([, props]) => props);

beforeEach(() => {
  setLocale("en");
  localStorage.clear();
  sessionStorage.clear();
  f.dispatch.mockReset();
  f.onDone.mockReset();
  f.track.mockReset();
  f.api.mockReset();
  f.usageData.mockReset();
  f.checks = [];
  f.check = () => Promise.resolve({ ok: true });
  f.api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.endsWith("/check")) { f.checks.push(path); return f.check(); }
    return path === "/api/instances" ? { instances: f.state.instances } : JSON.parse(init?.body ?? "{}");
  });
  f.state = { instances: [claude(true, "passed")], config: { onboarding: EMPTY_ONBOARDING, profile: { name: "" } }, bots: [maus], groups: [], hydrated: true, cloudAdd: null };
  stageIntro(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("a new install with an AI working", () => {
  it("asks for a goal without calling the AI and allows starting with just MausBot", async () => {
    await show();
    for (const gone of ["Meet MausBot", "Next", "Introducing your Chief of Staff", "Create Chief of Staff", "Hand off any task"]) expect(text()).not.toContain(gone);
    expect(host.querySelector("[data-goal]")).toBeNull();
    expect(button("Connect another AI")).toBeDefined();
    expect(f.api).not.toHaveBeenCalled();
    await press("Continue with Claude");
    expect(host.querySelectorAll("[data-goal]")).toHaveLength(4);
    expect(host.querySelector("[data-goa-example]")).toBeNull();
    expect(f.onDone).not.toHaveBeenCalled();
    await press("Start with a chat instead");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(f.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true } });
    expect(introStaged("maus"), "its first messages arrive one at a time").toBe(true);
    expect(f.checks, "nothing is sent to the AI").toEqual([]);
    expect(completed()).toEqual([{ reason: "completed", at: "meet", replay: false }]);
    await act(async () => {});
    expect(saved()).toEqual([{ privacy: { usageData: true } }, { onboarding: expect.objectContaining({ version: WELCOME_VERSION, hintsSeen: [MET_CHIEF_HINT, ...whatsNew] }) }]);
  });

  it("keeps a ready Claude account from taking over a ChatGPT choice", async () => {
    const chatgpt = { ...claude(true), instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT" };
    f.state.instances = [claude(true), chatgpt];
    await show();
    expect(f.checks).toEqual([]);
    expect(host.querySelector("[data-goal]")).toBeNull();
    await press("Continue with ChatGPT");
    expect(f.checks).toEqual(["/api/instances/chatgpt/check"]);
    expect(host.querySelectorAll("[data-goal]")).toHaveLength(4);
  });

  it.each(["business", "app", "life", "money"])("creates two bots and starts %s exactly once", async (goal) => {
    const posts: { path: string; body: any }[] = [];
    f.api.mockImplementation(async (path: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (path === "/api/bots") return { bot: body };
      if (path === "/api/groups") return { group: { ...body, id: "room", threadId: "topic" } };
      return {};
    });
    await show();
    await press("Continue with Claude");
    const pick = host.querySelector<HTMLButtonElement>(`[data-goal="${goal}"]`)!;
    await act(async () => { pick.click(); pick.click(); });
    expect(posts.slice(0, 4).map(({ path }) => path)).toEqual(["/api/bots", "/api/bots", "/api/groups", "/api/groups/room/messages"]);
    const ids = posts.slice(0, 2).map(({ body }) => body.id);
    expect(new Set(ids).size).toBe(2);
    expect(posts[2]!.body.memberIds).toEqual(ids);
    expect(posts[3]!.body).toMatchObject({ mentions: ids, threadId: "topic" });
    for (const { body } of posts.slice(0, 2)) {
      expect(body.modelSelection).toEqual({ instanceId: "claude", model: "m" });
      expect(posts[3]!.body.text).toContain(body.name);
    }
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("room");
    expect(introStaged("maus")).toBe(false);
  });

  it("does not send to a paused teammate on retry", async () => {
    const bots: { id: string }[] = [];
    f.api.mockImplementation(async (path: string, init: { body?: string }) => {
      if (path === "/api/bots") {
        const bot = JSON.parse(init.body!);
        bots.push(bot);
        return { bot, paused: bots.length === 1 };
      }
      if (path === "/api/bots?messages=0") return { bots, groups: [] };
      return {};
    });
    await show();
    await press("Continue with Claude");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-goal]")!.click());
    await press("Try again");
    expect(text()).toContain("A new bot is paused");
    expect(bots).toHaveLength(2);
    expect(f.api.mock.calls.some(([path]) => path === "/api/groups")).toBe(false);
  });

  it("recovers a lost send response without making a second team or a new send ID", async () => {
    const bots: { id: string }[] = [];
    const sends: string[] = [];
    const room = { id: "r", threadId: "t", memberIds: [] as string[] };
    f.api.mockImplementation(async (path: string, init: { body?: string }) => {
      const body = JSON.parse(init.body ?? "{}");
      if (path === "/api/bots") { bots.push(body); return { bot: body }; }
      if (path === "/api/groups") { room.memberIds = body.memberIds; return { group: room }; }
      if (path === "/api/bots?messages=0") return { bots, groups: [room] };
      if (path.endsWith("/messages")) {
        sends.push(body.sendId);
        if (sends.length === 1) throw new Error("Connection lost");
      }
      return {};
    });
    await show();
    await press("Continue with Claude");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-goal]")!.click());
    expect(f.onDone).not.toHaveBeenCalled();
    expect(text()).toContain("Connection lost");
    await press("Try again");
    expect(bots).toHaveLength(2);
    expect(sends).toEqual([expect.any(String), sends[0]]);
    expect(f.dispatch.mock.calls.filter(([a]) => a.type === "groupPatched")).toHaveLength(2);
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("r");
  });

  it("makes MausBot the Chief where there is none, and puts it back in the sidebar", async () => {
    f.state = { ...f.state, bots: [{ ...maus, chiefOfStaff: false, sidebarHidden: true }] };
    await show();
    await key("Escape");
    expect(f.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true, sidebarHidden: false, chiefOfStaff: true } });
  });

  it("waits for the bots, the AIs and who is signed in before it decides anything", async () => {
    f.state = { ...f.state, hydrated: false };
    await show();
    f.state = { ...f.state, hydrated: true, instances: [] };
    await show();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(host.querySelector("[data-welcome]")?.getAttribute("data-welcome"), "an empty cover while it waits").toBe("waiting");
    f.state = { ...f.state, instances: [claude(true)] };
    await show();
    await press("Continue with Claude");
    await press("Start with a chat instead");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("opens the chat that is there where MausBot met the person already, another bot is the Chief, or there is no MausBot", async () => {
    for (const bots of [[{ ...maus, welcomed: true }], [{ ...maus, chiefOfStaff: false }, { ...maus, id: "research", defaultBot: undefined, chiefOfStaff: true }], []]) {
      f.onDone.mockReset();
      f.dispatch.mockReset();
      f.state = { ...f.state, bots };
      await act(async () => root.unmount());
      root = createRoot(host);
      await show();
      expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
      expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
    }
  });
});

describe("What's new", () => {
  it("counts as seen for someone new, here, in this browser and on this desktop: the first reply is theirs", async () => {
    const seen = vi.fn(async (_id: string) => {});
    vi.stubGlobal("ogb", { remoteClient: { active: false }, desktopNotices: { seen } });
    await show();
    await press("Continue with Claude");
    await press("Start with a chat instead");
    await act(async () => {});
    expect(saved().find((patch) => patch.onboarding).onboarding.hintsSeen).toEqual([MET_CHIEF_HINT, ...whatsNew]);
    expect(whatsNew.map((id) => localStorage.getItem(id))).toEqual(whatsNew.map(() => "1"));
    expect(seen.mock.calls.map(([id]) => id)).toEqual(whatsNew);
  });

  it("stays for someone who used an earlier version: a welcome finished before, or a reply had already", async () => {
    f.state = { ...f.state, config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-09-01T00:00:00.000Z", version: WELCOME_VERSION - 1 } } };
    await show();
    await act(async () => {});
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT]);
    expect(localStorage.getItem(WHATS_NEW_NOTICE)).toBeNull();

    f.api.mockClear();
    f.state = { ...f.state, config: { onboarding: EMPTY_ONBOARDING }, bots: [{ ...maus, tasks: [{ threadId: "t", title: "", createdAt: 1, usage: { turns: 2 } }] }] };
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    await act(async () => {});
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT]);
    expect(localStorage.getItem(WHATS_NEW_NOTICE)).toBeNull();
  });
});

describe("the usage-data box", () => {
  const box = () => host.querySelector<HTMLInputElement>("[data-welcome-usage-data]");
  const privacy = () => saved().filter((patch) => patch.privacy).map((patch) => patch.privacy);

  it("is ticked on the first screen, links to the privacy docs, and left ticked keeps usage data on, here and on the server", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(box()?.checked).toBe(true);
    expect(box()!.closest("label")!.querySelector("a")?.getAttribute("href")).toBe("https://docs.openmausbot.com/docs/security/analytics");
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(true);
    expect(privacy()).toEqual([{ usageData: true }]);
  });

  it("unticked, keeps it off, here and on the server", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    await act(async () => { box()!.click(); });
    expect(box()?.checked).toBe(false);
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(false);
    expect(privacy()).toEqual([{ usageData: false }]);
  });

  it("starts unticked where usage data was turned off before, so showing the welcome again never turns it back on", async () => {
    await (await import("@/lib/usage-data")).setLocalUsageChoice(false);
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(box()?.checked).toBe(false);
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(false);
    await (await import("@/lib/usage-data")).setLocalUsageChoice(true);
  });

  it("keeps an opt-out on the provider screen even with a ready account", async () => {
    await (await import("@/lib/usage-data")).setLocalUsageChoice(false);
    await show();
    expect(box()?.checked).toBe(false);
    expect(localStorage.getItem("omb-analytics-opt-out")).toBe("1");
    expect(privacy()).toEqual([]);
    await (await import("@/lib/usage-data")).setLocalUsageChoice(true);
  });
});

describe("with no AI working yet", () => {
  it("shows one screen with the sign-ins and nothing that looks like it works but doesn't", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(host.querySelector("h1")?.textContent).toBe("Welcome to MausBot");
    expect(text()).toContain("Connect an AI to start.");
    expect(host.querySelector("[data-goa-example], [data-goal]")).toBeNull();
    expect(text()).not.toContain("Share result");
    expect(host.querySelector("[data-demo-composer]")).toBeNull();
    expect(button("Next")).toBeUndefined();
    expect(button("Sign in with Claude")).toBeDefined();
    expect(button("Connect another AI")).toBeDefined();
    expect(host.querySelector("[data-engine-setup]"), "no setup card on the screen itself").toBeNull();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(f.track).toHaveBeenCalledWith("onboarding_step", { step: "meet", replay: false });
  });

  it("Set up later lands in MausBot's chat as well", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    await press("Set up later");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(introStaged("maus")).toBe(true);
    expect(completed()).toEqual([{ reason: "skipped", at: "meet", replay: false }]);
    expect(saved().some((patch) => patch.onboarding?.hintsSeen.includes("first-goal-later"))).toBe(true);
  });

  it("keeps the original onboarding completion when someone connects later", async () => {
    f.state = { ...f.state, config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-12-10", hintsSeen: ["first-goal-later"] } } };
    await show({ deferred: true });
    await press("Start with a chat instead");
    expect(saved()).toEqual([{ onboarding: { hintsSeen: ["first-goal-later", "first-goal-done"] } }]);
    expect(completed()).toEqual([]);
  });

  it("asks for a goal once a newly connected AI has answered its one test message", async () => {
    f.state = { ...f.state, instances: [claude(false)] };
    await show();
    expect(f.checks).toEqual([]);
    await press("Connect another AI");
    f.state = { ...f.state, instances: [claude(true)] };
    await show();
    await act(async () => {});
    expect(f.checks).toEqual(["/api/instances/claude/check"]);
    expect(f.onDone).not.toHaveBeenCalled();
    expect(text()).toContain("What do you want to do first?");
    await press("Start with a chat instead");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(completed()).toEqual([{ reason: "completed", at: "meet", replay: false }]);
  });

  it("asks for an AI whose test message got no answer, and says why", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(true, "failed")] };
    await show();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Claude");
    await press("Connect another AI");
    expect(host.querySelector("[data-connect-ai] [data-ai-silent]")).not.toBeNull();
  });

  describe("after a failed test message", () => {
    const failed = (aiTestReason: InstanceInfo["aiTestReason"], aiTestError: string): InstanceInfo =>
      ({ ...claude(true, "failed"), access: "subscription", authentication: { method: "paste-code" }, aiTestReason, aiTestError } as InstanceInfo);
    const signedOut = "Claude isn't signed in on this computer anymore. Sign in again, then check again.";
    const alert = () => host.querySelector("[role=alert]")?.textContent ?? "";

    it.each([["usage_limit", "Your Claude usage limit has been reached."], ["timeout", "Claude didn't answer within 90 seconds."]] as const)(
      "%s: Continue sends a new test message, shows that it waits, and says why again or goes on", async (reason, error) => {
        f.state = { ...f.state, instances: [failed(reason, error)] };
        await show();
        expect(alert()).toContain(error);
        expect(f.checks).toEqual([]);
        let answer!: (value: object) => void;
        f.check = () => new Promise((resolve) => { answer = resolve; });
        await press("Continue with Claude");
        expect(f.checks).toEqual(["/api/instances/claude/check"]);
        expect(button("Waiting for Claude…")).toBeDefined();
        expect(alert()).toBe("");
        await act(async () => { answer({ ok: false, reason, error }); });
        expect(alert()).toContain(error);
        await press("Continue with Claude");
        await act(async () => { answer({ ok: true }); });
        expect(f.checks).toHaveLength(2);
        expect(text()).toContain("What do you want to do first?");
      });

    it("Check again lands even when the AI list stops reading failed while the test runs", async () => {
      f.state = { ...f.state, instances: [failed("timeout", "No answer.")] };
      await show();
      let answer!: (value: object) => void;
      f.check = () => new Promise((resolve) => { answer = resolve; });
      await press("Check again");
      f.state = { ...f.state, instances: [claude(true, "testing")] };
      await show();
      expect(button("Waiting for Claude…")).toBeDefined();
      await act(async () => { answer({ ok: true }); });
      expect(text()).toContain("What do you want to do first?");
    });

    it("signed out: offers the sign-in in place, though the AI list still reads signed in, and tests again after it", async () => {
      f.state = { ...f.state, instances: [failed("signed_out", signedOut)] };
      const respond = f.api.getMockImplementation()!;
      f.api.mockImplementation(async (path: string, init?: { body?: string }) =>
        path.endsWith("/auth/start") ? { auth: { phase: "waiting", flowId: "one", authorizationUrl: null } } : path.endsWith("/auth/complete") ? { ok: true } : respond(path, init));
      await show();
      expect(alert()).toContain(signedOut);
      expect(button("Continue with Claude")).toBeUndefined();
      await press("Sign in with Claude");
      expect(f.checks, "no test before the sign-in is done").toEqual([]);
      const field = host.querySelector<HTMLInputElement>("[data-sign-in=paste] input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "the-code");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(f.api).toHaveBeenCalledWith("/api/instances/claude/auth/complete", { method: "POST", body: JSON.stringify({ flowId: "one", code: "the-code" }) });
      expect(f.checks).toEqual(["/api/instances/claude/check"]);
      expect(text()).toContain("What do you want to do first?");
    });

    it("signed out at the computer itself: opens Terminal, stays ready to open it again, and Check again goes on", async () => {
      f.state = { ...f.state, claudeSignIn: "terminal", instances: [failed("signed_out", signedOut)] };
      await show();
      await press("Sign in with Claude");
      expect(f.api).toHaveBeenCalledWith("/api/instances/claude/auth/terminal", { method: "POST", body: "{}" });
      expect(f.checks).toEqual([]);
      expect(button("Sign in with Claude")).toBeDefined();
      await press("Check again");
      expect(text()).toContain("What do you want to do first?");
    });

    it("signed out: Connect another AI lists its sign-in too", async () => {
      f.state = { ...f.state, instances: [failed("signed_out", signedOut)] };
      await show();
      await press("Connect another AI");
      expect(host.querySelector('[data-connect-ai] [data-engine-setup="claude"]')).not.toBeNull();
    });

    it("signed out, for an AI without a pill of its own: its button opens the dialog with its sign-in", async () => {
      f.state = { ...f.state, instances: [{ ...failed("signed_out", "Grok Build isn't signed in."), instanceId: "grokBuild", driverKind: "grokBuild", displayName: "Grok Build", authentication: { method: "device-code" } } as InstanceInfo] };
      await show();
      await press("Sign in with Grok Build");
      expect(f.checks).toEqual([]);
      expect(host.querySelector('[data-connect-ai] [data-engine-setup="grokBuild"]')).not.toBeNull();
    });
  });

  it("offers Claude, ChatGPT and OpenCode as equal pills, Claude first and the one Enter presses", async () => {
    const plan = { instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT plan", install: { docsUrl: "https://example.test" },
      snapshot: { state: "available", authenticated: false }, authentication: { method: "browser-pkce" }, models: { default: "m", options: [] } } as InstanceInfo;
    f.state = { ...f.state, instances: [signIn(), plan, notInstalledOpenCode] };
    await show();
    const pills = [...host.querySelectorAll("[data-first-ais] button")].map((node) => node.textContent);
    expect(pills).toEqual(["Sign in with Claude", "Sign in with ChatGPT", "Install OpenCode"]);
    expect([...host.querySelectorAll("[data-primary]")].map((node) => node.textContent), "one primary pill").toEqual(["Sign in with Claude"]);
  });

  it("installs OpenCode from its pill and lands once its free model answered, since the person picked it", async () => {
    f.state = { ...f.state, instances: [signIn(), notInstalledOpenCode] };
    await show();
    await press("Install OpenCode");
    expect(f.api).toHaveBeenCalledWith("/api/instances/opencodeGo/install", { method: "POST" });
    f.state = { ...f.state, instances: [signIn(), { ...freeOpenCode, snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] }, aiTest: undefined }] };
    await show();
    expect(button("Waiting for OpenCode…")).toBeDefined();
    expect(f.checks).toEqual([]);
    f.state = { ...f.state, instances: [signIn(), { ...freeOpenCode, aiTest: undefined }] };
    await show();
    await act(async () => {});
    expect(f.checks).toEqual(["/api/instances/opencodeGo/check"]);
    expect(f.onDone).not.toHaveBeenCalled();
    expect(text()).toContain("What do you want to do first?");
    await press("Start with a chat instead");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("says OpenCode is free before it is picked, how much has downloaded after, and offers to try again when it fails", async () => {
    let fail!: (cause: Error) => void;
    f.api.mockImplementation((path: string, init?: { method?: string }) => {
      if (!path.endsWith("/install")) return Promise.resolve({});
      if (init?.method === "POST") return new Promise((_, reject) => { fail = reject; });
      return Promise.resolve({ installing: true, step: { phase: "downloading", bytes: 41_200_000, total: 122_641_607 } });
    });
    f.state = { ...f.state, instances: [signIn(), notInstalledOpenCode] };
    await show();
    expect(host.querySelector("[data-first-ais]")!.textContent).toContain("Free models, no account needed.");
    await press("Install OpenCode");
    expect(button("Downloading… 41 of 123 MB")).toBeDefined();
    await act(async () => fail(new Error("The OpenCode download stopped partway. Check the internet connection and try again.")));
    expect(host.querySelector("[role=alert]")?.textContent).toContain("The OpenCode download stopped partway.");
    await press("Try again");
    expect(f.api.mock.calls.filter(([path, init]) => path.endsWith("/install") && init?.method === "POST")).toHaveLength(2);
    expect(button("Downloading… 41 of 123 MB")).toBeDefined();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("uses an OpenCode that already works only once its pill is pressed", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(false)] };
    await show();
    expect(f.onDone).not.toHaveBeenCalled();
    await press("Connect OpenCode");
    await act(async () => {});
    expect(f.onDone).not.toHaveBeenCalled();
    expect(text()).toContain("What do you want to do first?");
    await press("Start with a chat instead");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("Escape sets up later, and Enter presses the first pill, never past an AI still to connect", async () => {
    f.state = { ...f.state, instances: [claude(false)] };
    await show();
    await key("Enter");
    expect(host.querySelector("[data-connect-ai]"), "Enter pressed Connect Claude").not.toBeNull();
    expect(f.onDone).not.toHaveBeenCalled();
    await act(async () => { host.querySelector("[data-connect-ai]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(f.onDone, "Escape closed the dialog only").not.toHaveBeenCalled();
    await key("Escape");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });
});

describe("a hosted place's admin", () => {
  it("goes straight to the team's chat: the organization provides the AI and the Chief, and nothing is tested", async () => {
    f.state = { ...f.state, instances: [] };
    await show({ hosted: true });
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
    expect(f.checks).toEqual([]);
  });
});
