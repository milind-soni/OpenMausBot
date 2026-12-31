import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  claudePlanName, claudeRenewalDue, claudeSignedInText, claudeSignInCommand, claudeSignInDaysLeft, claudeSignInOffered, claudeSignInWay,
} from "@/lib/claude-sign-in";
import type { InstanceInfo } from "@/state/store";
import { ClaudeRenewal, ClaudeSignInFacts, claudeSignInLink } from "./ClaudeSignIn";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const inDays = (days: number) => new Date(NOW + days * 86_400_000).toISOString();
const claude = (extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] }, ...extra,
} as InstanceInfo);

describe("the Claude sign-in link shown in Settings", () => {
  it("is only ever Anthropic's own page over https", () => {
    expect(claudeSignInLink("https://claude.com/cai/oauth/authorize?code=true&state=x")).toBe("https://claude.com/cai/oauth/authorize?code=true&state=x");
    expect(claudeSignInLink("https://console.anthropic.com/oauth/authorize")).toBeTruthy();
    expect(claudeSignInLink("https://sub.claude.ai/x")).toBeTruthy();
    expect(claudeSignInLink("http://claude.com/x")).toBeNull();
    expect(claudeSignInLink("https://claude.com.evil.example/x")).toBeNull();
    expect(claudeSignInLink("https://evil.example/?u=https://claude.com")).toBeNull();
    expect(claudeSignInLink("https://a:b@claude.com/x")).toBeNull();
    expect(claudeSignInLink(null)).toBeNull();
    expect(claudeSignInLink("not a url")).toBeNull();
  });
});

describe("which way a viewer signs Claude in", () => {
  it("is Terminal only when the server says so, and the two steps otherwise", () => {
    expect(claudeSignInWay("terminal")).toBe("terminal");
    for (const value of [undefined, null, "in-app", "Terminal", 1]) expect(claudeSignInWay(value)).toBe("in-app");
  });

  it("offers Terminal for a plan account, and the two steps only where the server runs them", () => {
    expect(claudeSignInOffered(claude(), "terminal")).toBe(true);
    expect(claudeSignInOffered(claude(), "in-app")).toBe(false);
    expect(claudeSignInOffered(claude({ authentication: { method: "paste-code" } }), "in-app")).toBe(true);
    expect(claudeSignInOffered(claude({ ownSignIn: true, readOnly: true }), "terminal")).toBe(false);
    expect(claudeSignInOffered(claude({ ownSignIn: true, readOnly: true, authentication: { method: "paste-code" } }), "terminal")).toBe(true);
    for (const extra of [{ access: "api" }, { access: "custom" }, { readOnly: true }, { managed: { organizationId: "o", organizationName: "Acme" } }, { driverKind: "codex" }] as const) {
      expect(claudeSignInOffered(claude(extra), "terminal")).toBe(false);
    }
  });

  it("copies the server's command, the bare one without it, or none when only that would reach the app's own copy", () => {
    expect(claudeSignInCommand(claude())).toBe("claude auth login");
    const account = { configDir: "/x/.claude-work", signInCommand: "(export CLAUDE_CONFIG_DIR=…; claude auth login)", signInShell: "sh", isDefault: false } as const;
    expect(claudeSignInCommand(claude({ claudeAccount: account }))).toBe(account.signInCommand);
    const found = "('/home/a b/.local/bin/claude' 'auth' 'login')";
    expect(claudeSignInCommand(claude({ claudeAccount: { ...account, signInCommand: found, isDefault: true, configDir: "" } }))).toBe(found);
    expect(claudeSignInCommand(claude({ install: { appCopy: true } as InstanceInfo["install"] }))).toBeNull();
  });
});

describe("a signed-in Claude account", () => {
  it("names the account and its plan", () => {
    expect(claudeSignedInText({ email: "name@example.com", plan: "max" })).toBe("Signed in as name@example.com · Claude Max");
    expect(claudeSignedInText({ email: "name@example.com" })).toBe("Signed in as name@example.com");
    expect(claudeSignedInText({ plan: "pro" })).toBe("Signed in · Claude Pro");
    expect(claudeSignedInText({ method: "api-key" })).toBe("Uses an API key");
    expect(claudePlanName("Claude Team")).toBe("Claude Team");
    expect(claudePlanName("  ")).toBeUndefined();
  });

  it("says when its sign-in ends, and that a token from the environment shows no plan usage", () => {
    const html = renderToStaticMarkup(createElement(ClaudeSignInFacts, { account: { method: "login", signInEndsAt: "2026-11-23T12:00:00.000Z" } }));
    expect(html).toContain("Sign-in ends around Nov 23");
    expect(renderToStaticMarkup(createElement(ClaudeSignInFacts, { account: { method: "token", signInEndsAt: inDays(2) } })))
      .toContain("Signed in with a token from your environment. Plan usage isn&#x27;t available with this kind of sign-in.");
    expect(renderToStaticMarkup(createElement(ClaudeSignInFacts, { account: { method: "login" } }))).toBe("");
  });
});

describe("the renewal banner", () => {
  it("counts whole days left, rounding up, and reads nothing from an unknown or broken date", () => {
    expect(claudeSignInDaysLeft(inDays(2.5), NOW)).toBe(3);
    expect(claudeSignInDaysLeft(inDays(-0.5), NOW)).toBe(0);
    expect(claudeSignInDaysLeft(undefined, NOW)).toBeNull();
    expect(claudeSignInDaysLeft("soon", NOW)).toBeNull();
  });

  it("shows from seven days before the sign-in ends, and after it has ended", () => {
    expect(claudeRenewalDue({ signInEndsAt: inDays(8) }, NOW)).toBeNull();
    expect(claudeRenewalDue({ signInEndsAt: inDays(7.5) }, NOW)).toBeNull();
    expect(claudeRenewalDue({ signInEndsAt: inDays(7) }, NOW)).toBe(7);
    expect(claudeRenewalDue({ signInEndsAt: inDays(1) }, NOW)).toBe(1);
    expect(claudeRenewalDue({ signInEndsAt: inDays(-3) }, NOW)).toBe(-3);
    expect(claudeRenewalDue({}, NOW)).toBeNull();
    expect(claudeRenewalDue({ method: "api-key", signInEndsAt: inDays(1) }, NOW)).toBeNull();
    expect(claudeRenewalDue({ method: "token", signInEndsAt: inDays(1) }, NOW)).toBeNull();
  });

  it("says how long is left, with Sign in again", () => {
    const banner = (days: number) => renderToStaticMarkup(createElement(ClaudeRenewal, { account: { method: "login", signInEndsAt: inDays(days) }, onSignIn: () => {}, now: NOW }));
    expect(banner(3)).toContain("Your Claude sign-in ends in 3 days");
    expect(banner(3)).toContain(">Sign in again</button>");
    expect(banner(1)).toContain("Your Claude sign-in ends in 1 day<");
    expect(banner(-1)).toContain("Your Claude sign-in has ended");
    expect(banner(9)).toBe("");
  });
});
