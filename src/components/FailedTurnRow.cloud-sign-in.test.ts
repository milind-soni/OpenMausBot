// A Cloud's failed turn that wants its AI signed in there, a My Cloud bot's such row opened in place on the computer's
// page, and a usage limit's calm row.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { CLOUD_NOT_SIGNED_IN } from "../../shared/sign-in-notice";
import { TRIAL_CREDIT_REFUSED } from "../../shared/trial-credit";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { dispatch: vi.fn(), open: vi.fn() };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: {}, instances: [] as InstanceInfo[], bots: [{ id: "scout", name: "Scout", modelSelection: { instanceId: "claude", model: "sonnet" } }] },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./FailedTurnRow");
const { PageViewerContext } = await import("@/lib/cloud-sign-in");

const claude = (snapshot: Partial<InstanceInfo["snapshot"]>): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", ...snapshot } as InstanceInfo["snapshot"],
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
  authentication: { method: "paste-code" },
  models: { default: "sonnet", options: [] },
} as InstanceInfo);
const signedOut = claude({ authenticated: false });
const signedIn = claude({ authenticated: true });
const notRead = claude({ unverified: true });
/** The row a Cloud stores (server/host/cloud-sign-in-rows.ts). */
const refused = (resends = false): NonNullable<Message["tool"]> => failedTurnTool(
  resends ? "Claude isn't signed in on My Cloud yet. Once you sign in, your message is sent again by itself." : "Claude isn't signed in on My Cloud yet.",
  { setup: true, text: { key: resends ? CLOUD_NOT_SIGNED_IN.resends : CLOUD_NOT_SIGNED_IN.plain, params: { name: "Claude" } } },
);

function show(tool: NonNullable<Message["tool"]>, engine: InstanceInfo | undefined, botId = "scout", onRetry: (() => void) | undefined = vi.fn()) {
  const html = renderToStaticMarkup(createElement(FailedTurnRow, { tool, engine, botId, threadId: "thread-scout", onRetry }));
  const headline = /<svg[^>]*>[\s\S]*?<\/svg><span[^>]*>([^<]*)<\/span>/.exec(html)?.[1];
  const buttons = (html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []).map((button) => button.replace(/<[^>]+>/g, "").trim());
  return { html, headline, buttons };
}

beforeEach(() => {
  fixture.dispatch = vi.fn();
});

describe("a Cloud's failed turn whose AI isn't signed in there", () => {
  it("says so on the Cloud's page, with the sign-in itself below and no Retry", () => {
    const { html, headline, buttons } = show(refused(), signedOut);
    expect(headline).toBe("Claude isn&#x27;t signed in on My Cloud yet. Sign in below, then send your message again.");
    expect(buttons).toContain("Open Claude sign-in");
    expect(buttons).not.toContain("Retry");
    expect(html).toContain('data-error-row="current"');
    expect(html).not.toContain("data-limit-row");
  });

  it("says the message goes again by itself while the Cloud holds it", () => {
    const { headline, buttons } = show(refused(true), signedOut);
    expect(headline).toBe("Claude isn&#x27;t signed in on My Cloud yet. Once you sign in, your message is sent again by itself.");
    expect(buttons).toContain("Open Claude sign-in");
    expect(buttons).not.toContain("Retry");
  });

  it("offers Sign in, not only Retry, while the AI's status is not known yet", () => {
    for (const engine of [notRead, undefined]) {
      const { headline, buttons } = show(refused(), engine);
      expect(headline).toBe("Claude isn&#x27;t signed in on My Cloud yet. Sign in below, then send your message again.");
      expect(buttons).toEqual(["Sign in"]);
    }
  });

  it("keeps Retry once the AI is signed in, also where the Cloud said it sends the message again, in case it has not yet", () => {
    const plain = show(refused(), signedIn);
    expect(plain.headline).toBe("Claude isn&#x27;t signed in on My Cloud yet.");
    expect(plain.buttons).toEqual(["Retry"]);
    expect(show(refused(true), signedIn).buttons).toEqual(["Retry"]);
  });

  it("names a Team Cloud by its own name", () => {
    const team = (resends: boolean): NonNullable<Message["tool"]> => failedTurnTool(
      resends ? "Claude isn't signed in on Northwind yet. Once you sign in, your message is sent again by itself." : "Claude isn't signed in on Northwind yet.",
      { setup: true, text: { key: resends ? "chat.notice.teamCloudNotSignedInResends" : "chat.notice.teamCloudNotSignedIn", params: { name: "Claude", team: "Northwind" } } },
    );
    expect(show(team(false), signedOut).headline).toBe("Claude isn&#x27;t signed in on Northwind yet. Sign in below, then send your message again.");
    expect(show(team(true), signedOut).headline).toBe("Claude isn&#x27;t signed in on Northwind yet. Once you sign in, your message is sent again by itself.");
    expect(show(team(false), signedIn).headline).toBe("Claude isn&#x27;t signed in on Northwind yet.");
    const past = renderToStaticMarkup(createElement(FailedTurnRow, { tool: team(true), engine: signedOut, botId: "scout", threadId: "thread-scout", quiet: true }));
    expect(past).toContain(">Claude isn&#x27;t signed in on Northwind yet.</span>");
    for (const tool of [team(false), team(true)]) expect(renderToStaticMarkup(createElement(FailedTurnRow, { tool, engine: signedOut, botId: "scout" }))).not.toContain("My Cloud");
  });
});

describe("a team's member, who can't connect the team's AI", () => {
  const member = (tool: NonNullable<Message["tool"]>, engine: InstanceInfo | undefined, quiet = false) => renderToStaticMarkup(createElement(PageViewerContext.Provider, { value: { cloudHome: true, canSave: false, teamRole: "member" } as never },
    createElement(FailedTurnRow, { tool, engine, botId: "scout", threadId: "thread-scout", onRetry: vi.fn(), quiet })));
  const shown = (instance: InstanceInfo, more: Partial<InstanceInfo> = {}): InstanceInfo => ({ ...instance, readOnly: true, ...more });

  it.each([["current", false], ["past", true]] as const)("reads who can, with no sign-in of its own, until it is connected (%s row)", (row, quiet) => {
    for (const tool of [refused(), refused(true), failedTurnTool(TRIAL_CREDIT_REFUSED.used_up)]) {
      for (const engine of [shown(signedOut), undefined]) {
        const html = member(tool, engine, quiet);
        expect(html).toContain(">Scout&#x27;s AI isn&#x27;t connected. An admin can connect it.</span>");
        expect(html).not.toContain("<button");
        expect(html).toContain(`data-error-row="${row}"`);
      }
    }
    expect(member(refused(), shown(signedIn), quiet)).toContain("Retry");
  });

  it("signs in with their own Claude account where the AI is each person's own", () => {
    expect(member(refused(), shown(signedOut, { ownSignIn: true }))).toContain("Sign in below");
  });
});

describe("a Cloud sign-in row a later message came after", () => {
  it("no longer promises its message goes again by itself", () => {
    const html = renderToStaticMarkup(createElement(FailedTurnRow, { tool: refused(true), engine: signedOut, botId: "scout", threadId: "thread-scout", quiet: true }));
    expect(html).toContain(">Claude isn&#x27;t signed in on My Cloud yet.</span>");
    expect(html).not.toContain("sent again by itself</span>");
    expect(html).toContain('data-error-row="past"');
  });
});

describe("a My Cloud bot's failed turn opened in place on the computer's page", () => {
  it("points at My Cloud and never at this computer's own sign-in", () => {
    for (const tool of [refused(), refused(true)]) {
      const { headline, buttons, html } = show(tool, signedOut, "cloud:scout");
      expect(headline).toBe("Claude isn&#x27;t signed in on My Cloud yet.");
      expect(buttons).toEqual(["Open on My Cloud"]);
      expect(html).not.toContain("Open Claude sign-in");
    }
  });

  it("keeps an older Cloud's own words, still without this computer's sign-in", () => {
    const { headline, buttons, html } = show(failedTurnTool("Not logged in · Please run /login", { setup: true }), signedOut, "cloud:scout");
    expect(headline).toBe("Not logged in · Please run /login");
    expect(buttons).toEqual(["Open on My Cloud"]);
    expect(html).not.toContain("isn&#x27;t signed in");
  });
});

describe("what keeps today's words", () => {
  it("an account out of credits is no sign-in, on a Cloud or in place", () => {
    const credits = failedTurnTool("Your Anthropic account is out of credits. Add credits with Anthropic, then run it again.", { setup: true });
    const cloud = show(credits, signedIn);
    expect(cloud.html).not.toContain("My Cloud");
    expect(cloud.headline).toBe("Your Anthropic account is out of credits. Add credits with Anthropic, then run it again.");
    const placed = show(credits, signedOut, "cloud:scout");
    expect(placed.html).not.toContain("isn&#x27;t signed in");
    expect(placed.buttons).toEqual(["Open on My Cloud"]);
  });

  it("the computer's own bots", () => {
    const { headline, buttons } = show(failedTurnTool("Not logged in · Please run /login", { setup: true }), signedOut);
    expect(headline).toBe("Claude isn&#x27;t signed in yet. Sign in below, then send your message again.");
    expect(buttons).toContain("Open Claude sign-in");
  });
});

describe("a usage limit's row", () => {
  it("is drawn calm, not as an alarm, and other failures stay red", () => {
    const limit = failedTurnTool("Your Codex usage limit is used up. This is Codex's limit, not your MausBot plan. Wait for it to reset, or switch this bot to another AI.", {
      text: { key: "chat.notice.usageLimit", params: { provider: "Codex", detail: "", app: "MausBot" } },
    });
    const calm = show(limit, signedIn);
    expect(calm.html).toContain("data-limit-row");
    expect(calm.html).toContain('data-error-row="current"');
    expect(calm.html).toContain("border-hairline/40 bg-panel text-ink-secondary");
    expect(calm.html).not.toContain("bg-danger/10");
    expect(show(failedTurnTool("Something broke", { limitResetsAt: Date.now() + 60_000 }), signedIn).html).toContain("data-limit-row");
    for (const words of ["Your ClinePass allowance has run out. This is Cline's limit, not your MausBot plan. Wait for it to reset, or pick a free Cline model or another AI.", "Claude is at its usage limit."]) {
      expect(show(failedTurnTool(words), signedIn).html, words).toContain("data-limit-row");
    }
    const red = show(failedTurnTool("no activity for 10 minutes — the turn was stopped"), signedIn);
    expect(red.html).toContain("bg-danger/10");
    expect(red.html).not.toContain("data-limit-row");
  });
});
