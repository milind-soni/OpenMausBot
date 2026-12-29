// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appSlug, bundledLogo, tileColour } from "@/lib/app-marks";
import { APP_LOGOS } from "@/lib/app-logos";
import { APP_SITES } from "../../shared/app-sites";

type Module = typeof import("./ServiceIcon");
type Usage = typeof import("@/lib/usage-data");
let icon: Module, usage: Usage, root: Root, host: HTMLElement;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  usage = await import("@/lib/usage-data");
  icon = await import("./ServiceIcon");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const show = (card: Parameters<Module["ServiceIcon"]>[0]["card"]) => act(() => root.render(createElement(icon.ServiceIcon, { card })));
const UNKNOWN = { slug: "acmecrm", label: "Acme CRM", logo: "https://logos.composio.dev/api/acmecrm", domain: "acme.example" };

describe("an app's icon", () => {
  it("draws a known app's own mark, with no request, whatever the switch says", () => {
    usage.serverPrivacyArrived({ usageData: true, dailyCheckin: true });
    show({ slug: "gmail", label: "Gmail", logo: "https://logos.composio.dev/api/gmail", domain: "gmail.com" });
    expect(host.querySelector("[data-app-mark] path")?.getAttribute("fill")).toBe("#EA4335");
    expect(host.querySelector("img")).toBeNull();
    act(() => usage.serverPrivacyArrived({ usageData: false, dailyCheckin: true }));
    expect(host.querySelector("[data-app-mark]")).not.toBeNull();
  });

  it("draws a mark too dark for a dark theme in the text colour, and leaves every other its own", () => {
    const fill = (slug: string) => { show({ slug, label: slug, logo: null, domain: null }); return host.querySelector("[data-app-mark] path")!.getAttribute("fill"); };
    expect(["github", "sentry", "confluence"].map(fill)).toEqual(["currentColor", "currentColor", "currentColor"]);
    expect(fill("jira")).toBe("#0052CC");
  });

  it("finds the mark by the site when the card names no slug", () => {
    show({ label: "Google Sheets", logo: null, domain: "sheets.google.com" });
    expect(host.querySelector("[data-app-mark]")).not.toBeNull();
  });

  it("fetches an unknown app's logo, then its favicon, then shows a letter tile in the app's colour", () => {
    show(UNKNOWN);
    expect(host.querySelector("img")?.getAttribute("src")).toBe(UNKNOWN.logo);
    act(() => host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://www.google.com/s2/favicons?domain=acme.example&sz=64");
    act(() => host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")).toBeNull();
    const tile = host.querySelector<HTMLElement>("[data-letter-tile]")!;
    expect(tile.textContent).toBe("A");
    expect(tile.style.backgroundColor).not.toBe("");
  });

  it("fetches it whatever the privacy switches say", () => {
    const logo = () => host.querySelector("img")?.getAttribute("src");
    show(UNKNOWN);
    expect(logo(), "before the server's settings arrive").toBe(UNKNOWN.logo);
    act(() => usage.serverPrivacyArrived({ usageData: true, dailyCheckin: true }));
    act(() => { void usage.setLocalUsageChoice(false); });
    expect(logo(), "usage data off").toBe(UNKNOWN.logo);
    act(() => usage.serverPrivacyArrived({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY", dailyCheckin: true }));
    expect(logo(), "forced off by the server").toBe(UNKNOWN.logo);
    act(() => usage.serverPrivacyArrived({ offTheGrid: true, usageDataChoice: true, dailyCheckinChoice: true, usageData: false, dailyCheckin: false }));
    expect(logo(), "Off the grid").toBe(UNKNOWN.logo);
  });

  it("gives a known app with no vendored mark its brand colour", () => {
    expect(tileColour({ slug: "slack", label: "Slack" })).toBe("4A154B");
    expect(tileColour({ label: "Someone's app" })).toMatch(/^[0-9A-F]{6}$/);
    expect(tileColour({ label: "Someone's app" })).toBe(tileColour({ label: "Someone's app" }));
  });
});

describe("the vendored marks", () => {
  it("cover most of the sites the app knows, each a single SVG path with its colour", () => {
    const covered = Object.values(APP_SITES).filter((slug) => bundledLogo({ slug, label: slug }));
    expect(covered.length / Object.values(APP_SITES).length).toBeGreaterThan(0.7);
    for (const logo of Object.values(APP_LOGOS)) {
      expect(logo.hex).toMatch(/^[0-9A-F]{6}$/);
      expect(logo.path).toMatch(/^[Mm][\d.\-\s,a-zA-Z]+$/);
    }
    expect(appSlug({ label: "X", domain: "https://www.x.com/home" })).toBe("twitter");
    expect(appSlug({ label: "Docs", domain: "docs.google.com" })).toBe("googledocs");
    for (const lookalike of ["github.xyz", "github.com.example.net", "githubb.com", "google.com"]) expect(appSlug({ label: "?", domain: lookalike }), lookalike).toBeNull();
  });
});
