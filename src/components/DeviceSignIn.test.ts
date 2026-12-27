import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/state/store";
import { chatgptPlanLink, codexDeviceLink, deviceFlowUnavailable, DeviceSignInProgress, deviceSignInProvider, type DeviceSignInStatus, unavailableFlow } from "./DeviceSignIn";

afterEach(() => vi.unstubAllGlobals());

const waiting: DeviceSignInStatus = {
  phase: "waiting",
  flowId: "fixture-flow",
  authorizationUrl: "https://auth.openai.com/codex/device",
  userCode: "ABCD-12345",
  expiresAt: "2030-01-01T12:00:00.000Z",
};
const render = (auth: DeviceSignInStatus) => renderToStaticMarkup(createElement(DeviceSignInProgress, { auth }));

describe("Codex device sign-in UI", () => {
  it("shows the one-time code and an explicit official link, not a terminal command", () => {
    const html = render(waiting);
    expect(html).toContain("ABCD-12345");
    expect(html).toContain('href="https://auth.openai.com/codex/device"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Copy sign-in code");
    expect(html).toContain("Waiting for you");
    expect(html).not.toContain("codex login");
  });

  it("says how to turn on device code sign-in as step 1, before the code", () => {
    const html = render(waiting);
    const step = html.indexOf("1. If OpenAI says device code sign-in isn&#x27;t allowed, turn it on in ChatGPT Settings → Security");
    expect(step).toBeGreaterThan(-1);
    expect(html).toContain("your ChatGPT admin may need to");
    expect(html.indexOf("2. Enter this one-time code on OpenAI&#x27;s sign-in page")).toBeGreaterThan(step);
    expect(html.indexOf("ABCD-12345")).toBeGreaterThan(step);
  });

  it("says a flow the server lost was interrupted, and keeps the pairing reason for 401/403", () => {
    expect(unavailableFlow(new ApiError("This sign-in is no longer available in this browser. Start a new sign-in.", 404)))
      .toEqual({ phase: "failed", flowId: null, authorizationUrl: null, expiresAt: null, reason: "interrupted", message: "This sign-in was interrupted. Start again." });
    expect(unavailableFlow(new ApiError("gone", 410), true).message).toBe("This sign-in was interrupted. Start again.");
    expect(unavailableFlow(new ApiError("Your session ended.", 401)).message).toContain("still paired with Full access");
    expect(render(unavailableFlow(new ApiError("gone", 404)))).toContain("This sign-in was interrupted. Start again.");
    expect(unavailableFlow(new ApiError("Cut short.", 404, { reason: "interrupted" })).reason).toBe("interrupted");
    // A reason other than interrupted is not read as one, whatever the status.
    expect(unavailableFlow(new ApiError("Gone.", 404, { reason: "expired" })).message).toContain("still paired with Full access");
  });

  it("words a status the server ended as interrupted (a code, no message) in the person's language", () => {
    const html = render({ phase: "failed", flowId: "fixture-flow", authorizationUrl: null, expiresAt: null, reason: "interrupted" });
    expect(html).toContain("This sign-in was interrupted. Start again.");
    expect(html).not.toContain("could not be completed");
    expect(render({ phase: "failed", flowId: "fixture-flow", authorizationUrl: null, expiresAt: null, reason: "expired", message: "The ChatGPT sign-in code expired. Start sign-in again for a new code." }))
      .toContain("This code expired. Request a new code to try again.");
  });

  it.each([
    "http://auth.openai.com/codex/device",
    "https://auth.openai.com.evil.test/codex/device",
    "https://evil.test/",
    "https://auth.openai.com@evil.test/codex/device",
    "https://user@auth.openai.com/codex/device",
    "https://auth.openai.com/codex/device?redirect=evil",
    "https://auth.openai.com/codex/device#token",
    "javascript:alert(1)",
  ])("does not expose an unexpected sign-in URL: %s", (url) => {
    expect(codexDeviceLink(url)).toBeNull();
    const html = render({ ...waiting, authorizationUrl: url });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("href=");
    expect(html).not.toContain(waiting.userCode);
  });

  it("does not render an invalid code or expired challenge as actionable", () => {
    expect(render({ ...waiting, userCode: "this is not a device code" })).not.toContain("href=");
    const expired = render({ ...waiting, phase: "expired" });
    expect(expired).toContain("code expired");
    expect(expired).not.toContain(waiting.userCode);
    expect(expired).not.toContain("href=");
  });

  it.each(["succeeded", "cancelled", "failed"] as const)("renders the %s result without retaining the code", (phase) => {
    const html = render({ ...waiting, phase });
    expect(html).toContain('role="status"');
    expect(html).not.toContain(waiting.userCode);
    expect(html).not.toContain("href=");
  });

  it.each([401, 403, 404, 410])("stops an obsolete flow after HTTP %i instead of retrying forever", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "This flow no longer exists" }), { status })));
    const cause = await api("/fixture/auth/status").catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(ApiError);
    expect(cause.status).toBe(status);
    expect(deviceFlowUnavailable(cause)).toBe(true);
  });

  it("keeps transient network/provider failures retryable", () => {
    expect(deviceFlowUnavailable(new Error("Network interrupted"))).toBe(false);
    expect(deviceFlowUnavailable(new ApiError("Temporarily busy", 503))).toBe(false);
    expect(deviceFlowUnavailable(new ApiError("Rate limited", 429))).toBe(false);
  });
});

describe("ChatGPT plan browser sign-in", () => {
  const authorizationUrl = "https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=fixture&code_challenge=fixture";
  const renderBrowser = (auth: DeviceSignInStatus) => renderToStaticMarkup(createElement(DeviceSignInProgress, { auth, browserPkce: true }));

  it("uses the official browser flow without a device code or terminal command", () => {
    expect(chatgptPlanLink(authorizationUrl)).toBe(authorizationUrl);
    const html = renderBrowser({ ...waiting, authorizationUrl, userCode: undefined });
    expect(html).toContain("Continue with ChatGPT");
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Waiting for you");
    expect(html).not.toContain("Copy sign-in code");
    expect(html).not.toContain("codex login");
  });

  it.each([
    "http://auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com.evil.test/api/accounts/authorize",
    "https://user@auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com/api/accounts/authorize#secret",
    "https://auth.openai.com/codex/device",
    "https://auth.openai.com/api/accounts/authorize/",
    "javascript:alert(1)",
  ])("does not expose an unexpected browser sign-in URL: %s", (url) => {
    expect(chatgptPlanLink(url)).toBeNull();
    const html = renderBrowser({ ...waiting, authorizationUrl: url });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("href=");
  });

  it("has browser-specific cancellation and expiry text", () => {
    expect(renderBrowser({ ...waiting, phase: "cancelled" })).not.toContain("new code");
    expect(renderBrowser({ ...waiting, phase: "expired" })).not.toContain("code expired");
  });
});

describe("GitHub Copilot sign-in", () => {
  it("ends a sign-in to an account without a Copilot plan saying so, in Copilot's words", () => {
    const auth: DeviceSignInStatus = { phase: "failed", flowId: null, authorizationUrl: null, expiresAt: null, reason: "plan_required", message: "This GitHub account cannot use GitHub Copilot." };
    const html = renderToStaticMarkup(createElement(DeviceSignInProgress, { auth, provider: "copilot" }));
    expect(html).toContain("This GitHub account has no GitHub Copilot plan.");
    expect(html).toContain('href="https://github.com/features/copilot"');
    expect(html).not.toContain("Grok Build");
  });
});

describe("Grok Build sign-in, which shows only a link", () => {
  const link = "https://cursor.com/loginDeepControl?challenge=Jx1fQ3-Vq8kP0Yb_5rT2aWm7nC4dE6gH9iL0oS1uZ2y&uuid=3f2b8c1d-4e5a-4b6c-8d7e-9f0a1b2c3d4e&mode=login&redirectTarget=sdk";
  const grokBuild: DeviceSignInStatus = { phase: "waiting", flowId: "fixture-flow", authorizationUrl: link, expiresAt: "2030-01-01T12:00:00.000Z" };
  const renderGrokBuild = (auth: DeviceSignInStatus) => renderToStaticMarkup(createElement(DeviceSignInProgress, { auth, provider: "grokBuild" }));

  it("ends a sign-in to an account without a paid plan saying so, with the plans to pick from, not connected", () => {
    const html = renderGrokBuild({ ...grokBuild, phase: "failed", reason: "plan_required", message: "Grok Build needs a paid plan. Upgrade this account or sign in with a different one." } as DeviceSignInStatus);
    expect(html).toContain("Grok Build needs a paid plan. Upgrade this account or sign in with a different one.");
    expect(html).toContain('href="https://grok.com/pricing"');
    expect(html).not.toContain("Grok Build connected");
  });

  it("is Grok Build's own sign-in", () => {
    expect(deviceSignInProvider("grokBuild")).toBe("grokBuild");
    expect(deviceSignInProvider("codex")).toBe("codex");
  });

  it("shows the sign-in link to open on any device, with no code and no terminal command", () => {
    const html = renderGrokBuild(grokBuild);
    expect(html).toContain(`href="${link.replaceAll("&", "&amp;")}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Open Grok Build sign-in");
    expect(html).not.toContain("Copy sign-in code");
    expect(html).not.toMatch(/ChatGPT|OpenAI/);
    expect(html).not.toContain('role="alert"');
  });

  it.each([
    "https://cursor.com.evil.test/loginDeepControl?challenge=Jx1fQ3-Vq8kP0Yb_5rT2aWm7nC4dE6gH9iL0oS1uZ2y&uuid=3f2b8c1d-4e5a-4b6c-8d7e-9f0a1b2c3d4e",
    `${link}&token=secret`,
    "https://accounts.x.ai/device",
    "javascript:alert(1)",
  ])("does not expose an unexpected sign-in URL: %s", (url) => {
    const html = renderGrokBuild({ ...grokBuild, authorizationUrl: url });
    expect(html).toContain("Grok Build did not return a valid sign-in link");
    expect(html).not.toContain("href=");
  });

  it.each([
    ["cancelled", {}, "Sign-in cancelled"],
    ["succeeded", {}, "Grok Build connected"],
  ] as const)("ends a %s sign-in with one plain line", (phase, extra, line) => {
    const html = renderGrokBuild({ ...grokBuild, phase, ...extra });
    expect(html).toContain(line);
    expect(html).not.toContain("href=");
  });
});
