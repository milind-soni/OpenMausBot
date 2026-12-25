// These tests inject the CLI runner, so they never read or change the developer's real credentials.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { claudeAuthStatus, claudeLogins, claudeRefusedLogin, claudeSignedIn } from "./claude-auth-status.ts";
import { claudeAuthFailure } from "./claude-auth-recovery.ts";
import { claudeResultError } from "./claude.ts";
import { claudeApiErrorMessage, claudeEngineReset, claudeLimitFacts, claudeLimitError, claudeLimitMessage, claudeLimitRefusal, claudeUsageLimit, claudeVersionTooOld } from "./claude-limits.ts";
import { classifyError } from "./retry.ts";
import { failedTurnTool } from "../../shared/failed-turn.ts";
import { settingFix } from "../../shared/setting-fixes.ts";

describe("claudeRefusedLogin", () => {
  const signedIn = { authenticated: true, account: { email: "me@example.com" } };
  const env = {};

  it("reads a refused login signed out until a new login replaces it, a sign-out, or a sign-in here", () => {
    const login = claudeRefusedLogin();
    expect(login.stands(signedIn, "2027-01-01T00:00:00.000Z", env, true)).toBe(false);
    login.refuse();
    expect(login.stands(signedIn, "2027-01-01T00:00:00.000Z", env, true), "status still reports the refused login").toBe(true);
    expect(login.stands(signedIn, "2027-02-01T00:00:00.000Z", env, true), "a terminal sign-in gave a new end date").toBe(false);
    login.refuse();
    expect(login.stands({ authenticated: false }, undefined, env, true)).toBe(false);
    expect(login.stands(signedIn, "2027-02-01T00:00:00.000Z", env, true), "a sign-out clears the mark").toBe(false);
    login.refuse();
    login.renewed();
    expect(login.stands(signedIn, "2027-02-01T00:00:00.000Z", env, true)).toBe(false);
  });

  it("takes the refused login's end date from the first read after it when none came before", () => {
    const login = claudeRefusedLogin();
    login.refuse();
    expect(login.stands(signedIn, undefined, env, true)).toBe(true);
    expect(login.stands(signedIn, undefined, env, true)).toBe(true);
    expect(login.stands({}, undefined, env, true), "a read that says nothing changes nothing").toBe(false);
    expect(login.stands(signedIn, undefined, env, true)).toBe(true);
  });

  it("lets Terminal's sign-in through over a refused login only with evidence of a replacement", () => {
    const login = claudeRefusedLogin();
    login.stands(signedIn, "2027-01-01T00:00:00.000Z", env, true);
    login.refuse();
    expect(login.standsAfterTerminal({ ...signedIn, signInEndsAt: "2027-01-01T00:00:00.000Z" }, env, true), "Terminal not finished yet").toBe(true);
    expect(login.standsAfterTerminal({ ...signedIn, signInEndsAt: "2027-02-01T00:00:00.000Z" }, env, true)).toBe(false);
    expect(login.stands(signedIn, "2027-02-01T00:00:00.000Z", env, true)).toBe(false);
    const undated = claudeRefusedLogin();
    undated.refuse();
    expect(undated.standsAfterTerminal(signedIn, env, true)).toBe(true);
    expect(undated.stands(signedIn, undefined, env, true)).toBe(true);
    undated.renewed();
    expect(undated.standsAfterTerminal(signedIn, env, true)).toBe(false);
  });

  it("isolates refusals by home and holds the date across a partial status read", () => {
    const forHome = claudeLogins();
    const login = forHome("a");
    login.stands(signedIn, "2027-01-01", env, true);
    login.refuse();
    expect(forHome("b").stands(signedIn, undefined, env, true)).toBe(false);
    expect(forHome("a").stands(signedIn, undefined, env, true)).toBe(true);
    expect(login.standsAfterTerminal({ ...signedIn, signInEndsAt: "2027-01-01" }, env, true)).toBe(true);
    expect(login.standsAfterTerminal({ authenticated: true, account: { email: "new@example.com" } }, env, true)).toBe(false);
  });

  it("reads the first login after a sign-out as new, though a turn was refused in between", () => {
    const login = claudeRefusedLogin();
    login.stands(signedIn, undefined, env, true);
    login.stands({ authenticated: false }, undefined, env, true);
    login.refuse();
    expect(login.stands(signedIn, undefined, env, true)).toBe(false);
    login.refuse();
    expect(login.stands(signedIn, undefined, env, true), "this login was refused itself").toBe(true);
  });

  it("knows a new or refreshed login by the CLI's stored one, with the same address and no end date", () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-refused-login-"));
    const home = { CLAUDE_CONFIG_DIR: folder }, file = join(folder, ".credentials.json");
    const store = (accessToken: string, expiresAt = 1) => writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: "fixture-refresh", expiresAt } }));
    try {
      const login = claudeRefusedLogin();
      store("fixture-old");
      expect(login.stands(signedIn, undefined, home, true)).toBe(false);
      login.refuse();
      store("fixture-old", 2);
      expect(login.stands(signedIn, undefined, home, true), "the refused login, written again").toBe(true);
      store("fixture-new");
      expect(login.stands(signedIn, undefined, home, true)).toBe(false);
      store("fixture-refreshed-before-the-refusal");
      login.refuse();
      expect(login.stands(signedIn, undefined, home, true), "refreshed since the last read, then refused").toBe(true);
      rmSync(file);
      login.refuse();
      store("fixture-newest");
      expect(login.stands(signedIn, undefined, home, true), "signed out and in again with no status read between").toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("never marks a login that signing in again cannot fix", () => {
    const login = claudeRefusedLogin();
    login.refuse();
    expect(login.stands(signedIn, undefined, { ANTHROPIC_API_KEY: "sk-test" }, true)).toBe(false);
    expect(login.stands(signedIn, undefined, { CLAUDE_CODE_USE_BEDROCK: "1" }, true)).toBe(false);
    expect(login.stands(signedIn, undefined, env, false), "a managed account or a custom endpoint").toBe(false);
    expect(login.stands(signedIn, undefined, env, true)).toBe(true);
  });
});

describe("claudeSignedIn", () => {
  it("uses the CLI's machine-readable auth status", async () => {
    const run = ((cli, args, options, callback) => {
      expect(cli).toBe("claude-custom");
      expect(args).toEqual(["auth", "status", "--json"]);
      expect(options).toMatchObject({ timeout: 8000, env: { PATH: "/custom/bin" } });
      callback(null, '{"loggedIn":true}');
    }) satisfies typeof import("../procs.ts").execCli;

    expect(await claudeSignedIn("claude-custom", { PATH: "/custom/bin" }, run)).toBe(true);
  });

  it("uses loggedIn:false even though the real CLI exits with code 1", async () => {
    const run = ((_cli, _args, _options, callback) => {
      callback(new Error("exit code 1"), '{"loggedIn":false,"authMethod":"none"}');
    }) satisfies typeof import("../procs.ts").execCli;

    expect(await claudeSignedIn("claude", {}, run)).toBe(false);
  });

  it("leaves sign-in unknown, not signed out, when the command gives no readable status", async () => {
    const answering = (error: Error | null, stdout: string) => ((_cli, _args, _options, callback) => {
      callback(error, stdout);
    }) satisfies typeof import("../procs.ts").execCli;

    for (const [error, stdout] of [[new Error("auth status unavailable"), ""], [null, "not json"], [null, "null"], [null, "{}"], [null, '{"loggedIn":"yes"}']] as const) {
      expect(await claudeAuthStatus("claude", {}, answering(error, stdout)), stdout).toEqual({});
      expect(await claudeSignedIn("claude", {}, answering(error, stdout)), stdout).toBe(false);
    }
    expect(await claudeAuthStatus("claude", {}, answering(new Error("exit code 1"), '{"loggedIn":false}'))).toEqual({ authenticated: false });
  });
});

describe("claudeAuthFailure", () => {
  const LOGIN_TEXT = "Not logged in \u00b7 Please run /login";

  it("reads the signed-out turn the CLI actually sends", () => {
    // captured from claude 2.1.263 run with an empty CLAUDE_CONFIG_DIR
    expect(claudeAuthFailure({ error: "authentication_failed", is_api_error_message: true }, LOGIN_TEXT)).toBe(true);
  });

  it("still catches a flagged frame that does not name the reason", () => {
    expect(claudeAuthFailure({ is_api_error_message: true }, LOGIN_TEXT)).toBe(true);
    expect(claudeAuthFailure({ error: "api_error" }, "401 unauthorized")).toBe(true);
  });

  it("reads an expired OAuth session in a CLI-marked frame, and a model's prose about one as prose", () => {
    expect(claudeAuthFailure({ is_api_error_message: true }, "OAuth session expired. Please sign in again.")).toBe(true);
    expect(claudeAuthFailure({ error: "api_error" }, "Your OAuth token has expired")).toBe(true);
    expect(claudeAuthFailure({ error: "api_error" }, "OAuth token is not expired; the API request failed")).toBe(false);
    expect(claudeAuthFailure({ error: "api_error", is_api_error_message: true }, "The session could not be extended")).toBe(false);
    expect(claudeAuthFailure({}, "The OAuth session expired on the demo site.")).toBe(false);
  });

  it("leaves a model's own words alone", () => {
    expect(claudeAuthFailure({}, LOGIN_TEXT)).toBe(false);
    expect(claudeAuthFailure({}, "You are not logged in to npm; run npm login.")).toBe(false);
  });

  it("leaves other api errors to the retry classifier", () => {
    expect(claudeAuthFailure({ error: "api_error", is_api_error_message: true }, "API Error (529): overloaded")).toBe(false);
  });
});

describe("claudeVersionTooOld", () => {
  // the text the CLI relays when the API refuses a model newer than it
  const TOO_OLD = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";

  it("reads the api-error frame for a model this install is too old for", () => {
    expect(claudeVersionTooOld({ is_api_error_message: true }, TOO_OLD)).toBe(true);
    expect(claudeVersionTooOld({ error: "invalid_request" }, TOO_OLD)).toBe(true);
  });

  it("leaves a model's own words and other api errors alone", () => {
    expect(claudeVersionTooOld({}, TOO_OLD)).toBe(false);
    expect(claudeVersionTooOld({ is_api_error_message: true }, "API Error: 400 prompt is too long")).toBe(false);
  });
});

describe("Claude usage limits", () => {
  // Captured from 2.1.295: the rate_limit_event, and the same window on the refused call's api_error_params.
  const WEEKLY = { status: "rejected", resetsAt: 1791795600, rateLimitType: "seven_day", overageStatus: "rejected", overageDisabledReason: "org_level_disabled", isUsingOverage: false };
  const WEEKLY_TEXT = "You've hit your weekly limit \u00b7 resets Oct 12 at 2:30pm (Asia/Calcutta)";
  const BEFORE_RESET = Date.parse("2026-10-09T17:48:32Z");

  it("reads which window refuses the account, and only a refusal", () => {
    expect(claudeLimitRefusal(WEEKLY)).toEqual({ window: "seven_day", resetsAt: 1791795600 });
    expect(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "five_hour" })).toEqual({ window: "five_hour", resetsAt: 1791795600 });
    expect(claudeLimitRefusal({ status: "rejected" })).toEqual({ window: null, resetsAt: null });
    expect(claudeLimitRefusal({ ...WEEKLY, status: "allowed_warning" })).toBeNull();
    expect(claudeLimitRefusal({ ...WEEKLY, status: "allowed" })).toBeNull();
    expect(claudeLimitRefusal({ ...WEEKLY, isUsingOverage: true })).toBeNull();
    expect(claudeLimitRefusal(undefined)).toBeNull();
  });

  // Captured from a refused Fable call while the 5-hour window was allowed at 18%: the model ran on extra usage.
  const OUT_OF_CREDITS = { status: "rejected", resetsAt: 1793491200, overageDisabledReason: "out_of_credits", isUsingOverage: false, errorCode: "credits_required" };

  it("tells used-up extra-usage credits apart from a plan window, and holds the engine only for a window every model shares", () => {
    const credits = claudeLimitRefusal(OUT_OF_CREDITS);
    expect(credits).toEqual({ window: null, resetsAt: 1793491200, credits: true });
    expect(claudeLimitRefusal({ status: "rejected", overageDisabledReason: "out_of_credits" })?.credits).toBe(true);
    expect(claudeEngineReset(credits)).toBeUndefined();
    expect(claudeEngineReset(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "seven_day_opus" }))).toBeUndefined();
    expect(claudeEngineReset(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "seven_day_fable" }))).toBeUndefined();
    expect(claudeEngineReset(claudeLimitRefusal(WEEKLY))).toEqual({ limitResetsAt: 1791795600_000 });
    expect(claudeEngineReset(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "seven_day_overage_included" }))).toEqual({ limitResetsAt: 1791795600_000 });
    expect(claudeEngineReset(null)).toBeUndefined();
  });

  it("names what a limit refuses for the runtime error: the model's credits, its own window with that reset, or the account", () => {
    expect(claudeLimitFacts(claudeLimitRefusal(OUT_OF_CREDITS)), "no countdown to the billing period's end").toEqual({ limit: "credits" });
    expect(claudeLimitFacts(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "seven_day_opus" }))).toEqual({ limit: "model", limitResetsAt: 1791795600_000 });
    expect(claudeLimitFacts(claudeLimitRefusal(WEEKLY))).toEqual({ limit: "engine", limitResetsAt: 1791795600_000 });
    expect(claudeLimitFacts(claudeLimitRefusal({ status: "rejected" }))).toEqual({ limit: "engine" });
    expect(claudeLimitFacts(null)).toEqual({ limit: "engine" });
  });

  it("says a model's credits ran out, with no countdown to the billing reset", () => {
    const message = claudeLimitMessage(claudeLimitRefusal(OUT_OF_CREDITS), undefined, BEFORE_RESET, "America/Los_Angeles");
    expect(message).toContain("runs on extra usage for your account, and those credits are used up");
    expect(message).toContain("switch this bot to a model your plan includes");
    expect(message).not.toMatch(/reached its|resets|Oct 31/);
    expect(claudeLimitMessage(claudeLimitRefusal({ ...WEEKLY, rateLimitType: "seven_day_fable" }), undefined, BEFORE_RESET, "UTC")).toContain("choose another model for this bot");
  });

  it("knows the refused call by its code, its words or a refused account", () => {
    expect(claudeUsageLimit({ error: "rate_limit", is_api_error_message: true, api_error: "usage_limit_reached" }, "")).toBe(true);
    expect(claudeUsageLimit({ is_api_error_message: true }, WEEKLY_TEXT)).toBe(true);
    expect(claudeUsageLimit({ is_api_error_message: true }, "You've hit your session limit \u00b7 resets 3pm")).toBe(true);
    expect(claudeUsageLimit({ is_api_error_message: true }, "You've hit your Opus limit")).toBe(true);
    // An API key at the spend limit its owner set: HTTP 400, so the backup engines take over
    const spendLimit = "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.\"}}";
    expect(claudeUsageLimit({ error: "invalid_request", is_api_error_message: true }, spendLimit)).toBe(true);
    // 2.1.272 named the update, not the weekly limit its rate_limit_event refused
    const tooOld = "API Error: 400 Claude Code 2.1.272 does not support this model; version 2.1.280 or newer is required.";
    expect(claudeUsageLimit({ error: "invalid_request", is_api_error_message: true }, tooOld, true)).toBe(true);
    expect(claudeUsageLimit({ error: "invalid_request", is_api_error_message: true }, tooOld)).toBe(false);
    expect(claudeUsageLimit({}, WEEKLY_TEXT)).toBe(false);
    expect(claudeUsageLimit({ is_api_error_message: true }, "API Error: 429 You've hit your rate limit, retry in 5s")).toBe(false);
  });

  it("says which limit, when it resets, and what runs until then", () => {
    expect(claudeLimitMessage(claudeLimitRefusal(WEEKLY), WEEKLY_TEXT, BEFORE_RESET, "Asia/Calcutta"))
      .toBe("Your Claude weekly limit is used up. It resets Oct 12, 2:30 PM (Asia/Calcutta). This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.");
    expect(claudeLimitMessage({ window: "five_hour", resetsAt: 1791795600 }, undefined, BEFORE_RESET, "UTC"))
      .toBe("Your Claude 5-hour limit is used up. It resets Oct 12, 9:00 AM (UTC). This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.");
    expect(claudeLimitMessage({ window: "seven_day_opus", resetsAt: 1791795600 }, undefined, BEFORE_RESET, "UTC"))
      .toBe("Your Claude weekly Opus limit is used up. It resets Oct 12, 9:00 AM (UTC). This is Claude's limit, not your MausBot plan. For now, choose another model for this bot.");
    expect(claudeLimitMessage({ window: "seven_day_sonnet", resetsAt: null })).toBe("Your Claude weekly Sonnet limit is used up. This is Claude's limit, not your MausBot plan. For now, choose another model for this bot.");
    expect(claudeLimitMessage({ window: "overage", resetsAt: null }, "You're out of usage credits. Contact your admin to add more."))
      .toBe("Your Claude usage limit is used up (Claude says: \"You're out of usage credits. Contact your admin to add more\"). This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.");
    expect(claudeLimitMessage(claudeLimitRefusal(WEEKLY), WEEKLY_TEXT, 1791795600_000 + 1, "UTC")).toContain(`(Claude says: "${WEEKLY_TEXT}")`);
    expect(claudeLimitMessage(claudeLimitRefusal(WEEKLY), undefined, BEFORE_RESET, "Mars/Olympus")).toContain("It resets 2026-10-12 09:00 UTC.");
  });
});

describe("claudeResultError", () => {
  it("says what failed a turn that ended in an error result alone", () => {
    // 2.1.295, for a resumed session it no longer had
    expect(claudeResultError({ subtype: "error_during_execution", errors: ["No conversation found with session ID: 9de1"] }))
      .toBe("No conversation found with session ID: 9de1");
    expect(claudeResultError({ subtype: "error_max_turns", result: "Reached the turn limit " })).toBe("Reached the turn limit");
    expect(claudeResultError({ subtype: "error_during_execution", errors: [" "] })).toBe("Claude ended the turn with an error (error_during_execution).");
  });

  it("shows an error result's own words, never its synthetic message's stop_sequence nor the subtype success", () => {
    // 2.1.295's error result: subtype "success", is_error, the synthetic message's stop_reason, Claude's text as `result`
    const result = { type: "result", subtype: "success", is_error: true, stop_reason: "stop_sequence", api_error_status: 402, result: "Credit balance is too low" };
    expect(claudeResultError(result)).toBe('Your Claude account is out of credits (Claude says: "Credit balance is too low"). Add credits with Claude, then run it again.');
    expect(claudeResultError({ ...result, api_error_status: undefined, result: "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment." }))
      .toBe('Claude is overloaded right now (Claude says: "Repeated 529 Overloaded errors"). This is usually temporary, so try again in a few minutes.');
    for (const frame of [{ ...result, result: "" }, { ...result, result: undefined, terminal_reason: undefined }]) {
      expect(claudeResultError(frame)).toBe("Claude ended the turn with an error (unknown).");
    }
    expect(claudeResultError({ ...result, result: " ", terminal_reason: "api_error" })).toBe("Claude ended the turn with an error (api_error).");
    expect(claudeResultError({ ...result, result: "", terminal_reason: "api_error" })).not.toMatch(/stop_sequence|success/);
  });
});

describe("claudeApiErrorMessage", () => {
  it("names the cause an api-error frame's kind or status gives, and keeps the class of Claude's own words", () => {
    const cases: Array<[{ error?: string; api_error_status?: number }, string, string, string]> = [
      [{ error: "billing_error" }, "Credit balance is too low",
        'Your Claude account is out of credits (Claude says: "Credit balance is too low"). Add credits with Claude, then run it again.', "quota"],
      [{ error: "overloaded" }, "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.",
        'Claude is overloaded right now (Claude says: "Repeated 529 Overloaded errors"). This is usually temporary, so try again in a few minutes.', "overloaded"],
      [{ error: "unknown" }, 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
        "Claude is overloaded right now (HTTP 529). This is usually temporary, so try again in a few minutes.", "overloaded"],
      [{ error: "server_error" }, "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.",
        'Claude had a temporary server problem (Claude says: "Connection to the API was lost (ECONNRESET)"). Try again in a few minutes.', "connection_reset"],
      [{ error: "unknown" }, 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
        'Claude had a temporary server problem (HTTP 500; Claude says: "Internal server error"). Try again in a few minutes.', "server_error"],
      [{ error: "rate_limit" }, "Opus is experiencing high load, please use /model to switch to Sonnet",
        'Claude hit a rate limit (Claude says: "Opus is experiencing high load, please use /model to switch to Sonnet"). Wait a minute, then run it again.', "rate_limited"],
      [{ error: "invalid_request" }, 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 215000 tokens > 200000 maximum"}}',
        'Claude stopped with an error (HTTP 400; Claude says: "prompt is too long: 215000 tokens > 200000 maximum").', "invalid_request"],
    ];
    for (const [frame, text, words, kind] of cases) {
      expect(claudeApiErrorMessage(frame, text), text).toBe(words);
      expect(classifyError({ text: words }).reason, words).toBe(kind);
    }
  });

  it("keeps Claude's own words for a cause it does not name", () => {
    const text = "There's an issue with the selected model (claude-fixture). It may not exist or you may not have access to it.";
    expect(claudeApiErrorMessage({ error: "model_not_found" }, `${text} `)).toBe(text);
  });
});

describe("a Claude limit's plain words", () => {
  it("offer another AI or model as before, and classify as they did before: the account's usage limit as quota, a named window by its stop", () => {
    const usage = claudeLimitError({ window: null, resetsAt: null } as never, "You've hit your limit");
    const weekly = claudeLimitError({ window: "seven_day", resetsAt: 1791795600 }, undefined, 0, "UTC");
    expect(usage.message).toBe("Your Claude usage limit is used up (Claude says: \"You've hit your limit\"). This is Claude's limit, not your MausBot plan. For now, switch this bot to another AI or Claude account.");
    expect(classifyError({ text: usage.message }).reason).toBe("quota");
    expect(classifyError({ text: weekly.message }).reason, "the window's own name was never quota by its words; the stop says so").toBe("unknown");
    expect(classifyError({ text: "This Claude account has reached its weekly limit, which resets Oct 12, 9:00 AM (UTC). Until then, switch this bot to another AI or Claude account." }).reason).toBe("unknown");
    for (const failure of [usage, weekly]) expect(settingFix(failedTurnTool(failure.message, { text: failure.text }))).toBe("model");
  });
});

describe("a Claude limit's catalog key", () => {
  it("names the window and what to do meanwhile as parts, and the reset as a moment in its zone", () => {
    const at = { window: "five_hour", resetsAt: 1791795600 } as const;
    expect(claudeLimitError(at, undefined, 0, "UTC")).toEqual({
      message: claudeLimitMessage(at, undefined, 0, "UTC"),
      text: { key: "chat.notice.claudeLimitResets", params: { limit: "chat.notice.part.fiveHourLimit", meanwhile: "chat.notice.part.switchAccount", resetsAt: 1791795600_000, timeZone: "UTC", resets: expect.stringMatching(/ \(UTC\)$/), app: "MausBot" } },
    });
    expect(claudeLimitError({ window: "seven_day_opus" } as never, "Weekly limit reached.", 0, "UTC").text)
      .toEqual({ key: "chat.notice.claudeLimitSaid", params: { limit: "chat.notice.part.weeklyOpusLimit", meanwhile: "chat.notice.part.chooseModel", said: "Weekly limit reached", app: "MausBot" } });
    expect(claudeLimitError({ credits: true } as never, undefined, 0, "UTC").text).toEqual({ key: "chat.notice.claudeExtraUsage" });
    expect(claudeLimitError(at, undefined, 0, "Not/AZone").text).toBeUndefined();
  });
});
