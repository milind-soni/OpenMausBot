// A failed turn that one setting fixes offers that setting on its row, so nobody has to find it in Settings.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { SPEND_LIMIT_REFUSAL } from "../../shared/setting-fixes";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { dispatch: vi.fn(), bots: [] as Bot[], instances: [] as InstanceInfo[], admin: true as boolean | null, advanced: true, phone: false };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: {}, instances: fixture.instances, bots: fixture.bots },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/use-media-query", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/use-media-query")>(), useMediaQuery: () => fixture.phone }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./ChatView");

const CREDITS = "Your OpenRouter account is out of credits. Add credits with OpenRouter, then run it again.";
const SPEND = `${SPEND_LIMIT_REFUSAL} of $5.00 — an admin can raise it under Settings → Spending`;
const show = (tool: NonNullable<Message["tool"]>, room = false) =>
  renderToStaticMarkup(createElement(FailedTurnRow, { tool, engine: undefined, onRetry: vi.fn(), botId: "scout", threadId: room ? undefined : "t-scout" }));
const buttons = (html: string) => (html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []).map((button) => button.replace(/<[^>]+>/g, ""));

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { admin: true, advanced: true, phone: false, instances: [] });
  fixture.bots = [{ id: "scout", name: "Scout", threadId: "t-scout", modelSelection: { instanceId: "openrouter", model: "free-model" } } as Bot];
});

describe("a failed turn one setting fixes", () => {
  it("offers the bot's model picker when its AI is out of credits or limited, beside Retry", () => {
    for (const cause of [CREDITS, "Groq hit a rate limit (HTTP 429). Wait a minute, then run it again."]) {
      const html = show(failedTurnTool(cause));
      expect(html, cause).toContain('data-failed-turn-fix="model"');
      expect(html, cause).toContain("Switch model");
      expect(buttons(html).some((label) => label.includes("Retry")), cause).toBe(true);
    }
  });

  it("leaves the picker out in a room's row and on the phone layout, as the header does", () => {
    expect(show(failedTurnTool(CREDITS), true)).not.toContain("data-failed-turn-fix");
    fixture.phone = true;
    expect(show(failedTurnTool(CREDITS))).not.toContain("data-failed-turn-fix");
  });

  it("opens Spending for an admin in Advanced mode, and says the way in plain words to anyone else", () => {
    expect(buttons(show(failedTurnTool(SPEND)))).toEqual(["Open Spending"]);
    fixture.advanced = false;
    const simple = show(failedTurnTool(SPEND));
    expect(buttons(simple)).toEqual([]);
    expect(simple).toContain("Turn on Advanced mode at the bottom of Settings, then raise the spend limit in Settings → Spending.");
    fixture.admin = false;
    const member = show(failedTurnTool(SPEND));
    expect(buttons(member)).toEqual([]);
    expect(member).toContain("Ask the owner to raise the spend limit.");
  });

  it.each([
    "Stream ended without turnEnded — connection likely dropped mid-stream",
    "Error: RetriableError: Stream ended without turnEnded — connection likely dropped mid-stream",
    "Internal error: Stream ended without turnEnded — connection likely dropped mid-stream (session/prompt)",
  ])("guides the person to continue in the same chat, beside Retry, after %s", (cause) => {
    const html = show(failedTurnTool(cause));
    expect(html).toContain("Check what already ran, then send a follow-up in this chat with only the work that remains.");
    expect(html).toContain(cause);
    expect(buttons(html).some((label) => label.includes("Retry"))).toBe(true);
  });

  it("adds nothing to a failure no setting fixes, or for a bot it does not know", () => {
    expect(show(failedTurnTool("the process running this turn's AI ended — the turn was stopped"))).not.toContain("data-failed-turn-fix");
    fixture.bots = [];
    expect(show(failedTurnTool(CREDITS))).not.toContain("data-failed-turn-fix");
  });

  it("offers the same model on the bot's other account of that provider as a backup at a usage limit only", () => {
    const account = (instanceId: string, displayName: string) => ({ instanceId, displayName, driverKind: "claudeAgent",
      snapshot: { state: "available", authenticated: true }, models: { default: "claude-opus-5", options: [{ id: "claude-opus-5", label: "Opus" }] } }) as InstanceInfo;
    fixture.instances = [account("claude-work", "Claude (work)"), account("claude-home", "Claude (home)")];
    fixture.bots = [{ id: "scout", name: "Scout", threadId: "t-scout", modelSelection: { instanceId: "claude-work", model: "claude-opus-5" } } as Bot];
    const limited = show(failedTurnTool("Claude has reached its usage limit. It resets at 3:40 PM."));
    expect(buttons(limited)).toContain("Use Claude (home) as a backup");
    expect(buttons(show(failedTurnTool(CREDITS)))).not.toContain("Use Claude (home) as a backup");
  });
});
