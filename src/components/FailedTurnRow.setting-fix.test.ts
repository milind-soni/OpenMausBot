// A failed turn that one setting fixes offers that setting on its row, so nobody has to find it in Settings.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { SPEND_LIMIT_REFUSAL, TEAM_LIMIT_ROW } from "../../shared/setting-fixes";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { dispatch: vi.fn(), bots: [] as Bot[], admin: true as boolean | null, advanced: true, phone: false, config: {} };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.config, instances: [] as InstanceInfo[], bots: fixture.bots },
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
  Object.assign(fixture, { admin: true, advanced: true, phone: false, config: {} });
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

  it("offers it for a model that is gone, under the sentence the server wrote or the provider's own words", () => {
    const words = "OpenAI has shut down the model gpt-5, so this bot can't answer with it.";
    const retired = show(failedTurnTool(words, { text: { key: "chat.notice.modelRetired", params: { provider: "OpenAI", model: "gpt-5", replacement: "gpt-6.2-sol", detail: "" } } }));
    expect(retired).toContain(words.replace("'", "&#x27;"));
    expect(retired).toContain("Switch model");
    const unknown = show(failedTurnTool("upstream HTTP 404: The model `gpt-55` does not exist or you do not have access to it. (model_not_found)"));
    expect(unknown).toContain("<span class=\"min-w-0 break-words\">The model `gpt-55` does not exist");
    expect(unknown).toContain("Switch model");
  });

  it("leaves the picker out in a room's row and on the phone layout, as the header does", () => {
    expect(show(failedTurnTool(CREDITS), true)).not.toContain("data-failed-turn-fix");
    fixture.phone = true;
    expect(show(failedTurnTool(CREDITS))).not.toContain("data-failed-turn-fix");
  });

  it("opens Spending for an admin in Advanced mode or in a team's own layout, and says the way in plain words to anyone else", () => {
    expect(buttons(show(failedTurnTool(SPEND)))).toEqual(["Open Spending"]);
    fixture.advanced = false;
    const simple = show(failedTurnTool(SPEND));
    expect(buttons(simple)).toEqual([]);
    expect(simple).toContain("Turn on Advanced mode at the bottom of Settings, then raise the spend limit in Settings → Spending.");
    fixture.config = { team: { id: "team-1", name: "Acme" }, features: { teamLayout: true } };
    expect(buttons(show(failedTurnTool(SPEND)))).toEqual(["Open Spending"]);
    fixture.admin = false;
    const member = show(failedTurnTool(SPEND));
    expect(buttons(member)).toEqual([]);
    expect(member).toContain("Ask the owner to raise the spend limit.");
  });

  it("offers an admin to raise a team's own limit, tells a member who can, and leaves both to the line that replaces the composer", () => {
    const row = failedTurnTool("The team's limit is reached. Bots start again on Jan 1.", { text: { key: TEAM_LIMIT_ROW } });
    const team = { team: { id: "team-1", name: "Acme" }, features: { teamLayout: true } }, reached = { ...team, teamLimit: { resetsAt: Date.now() + 60_000 } };
    Object.assign(fixture, { advanced: false, config: reached });
    expect(buttons(show(row, true))).toEqual(["Raise it"]);
    expect(show(row, true)).toContain('data-team-note="quiet"');
    expect(buttons(show(row))).toEqual([]);
    fixture.admin = false;
    expect(buttons(show(row, true))).toEqual([]);
    expect(show(row, true)).toContain("Bots start again on Jan 1. An admin can raise it.</p>");
    expect(show(row)).not.toContain("An admin can raise it.");
    fixture.config = team;
    expect(show(row, true), "over").not.toContain("An admin can raise it.");
    expect(buttons(show(row))).toEqual(["Retry"]);
    fixture.admin = true;
    fixture.config = reached;
    Object.assign(fixture, { advanced: true });
    expect(buttons(show(row))).toEqual(["Open Spending"]);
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
    for (const cause of [
      "the process running this turn's AI ended — the turn was stopped",
      "upstream HTTP 503: No available channel for model gpt-5.6-sol under group default (model_not_found)",
      "upstream HTTP 429: The upstream load for gpt-5.6-sol is saturated (model_not_found)",
    ]) expect(show(failedTurnTool(cause)), cause).not.toContain("data-failed-turn-fix");
    fixture.bots = [];
    expect(show(failedTurnTool(CREDITS))).not.toContain("data-failed-turn-fix");
  });
});
