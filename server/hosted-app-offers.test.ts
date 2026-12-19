import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import de from "../src/locales/de.json" with { type: "json" };
import en from "../src/locales/en.json" with { type: "json" };
import ja from "../src/locales/ja.json" with { type: "json" };
import { HOSTED_MCP_APPS } from "../shared/hosted-mcp-apps.ts";
import { hostedAppOffers, type HostedAppOffer } from "./hosted-app-offers.ts";
import "./server-line-packs.ts";

const offer = (offers: HostedAppOffer[], id: string) => offers.find((candidate) => candidate.id === id)!;
const http = (name: string, url: string) => ({ name, type: "http", url });

describe("the hosted apps a phone is offered", () => {
  it("are the table's browser sign-in apps, in its order, with no key app", () => {
    const ids = hostedAppOffers([], undefined).apps.map((candidate) => candidate.id);
    expect(ids).toEqual(HOSTED_MCP_APPS.filter((app) => !("key" in app)).map((app) => app.id));
    expect(ids).not.toContain("vapi");
    expect(ids).not.toContain("telnyx");
    expect(ids[0]).toBe("adplug");
  });

  it("with nothing configured, each is added under its own name at its official address", () => {
    for (const candidate of hostedAppOffers([], undefined).apps) {
      const app = HOSTED_MCP_APPS.find((row) => row.id === candidate.id)!;
      expect(candidate).toMatchObject({ label: app.label, partner: "partner" in app, add: { name: app.id, url: app.url } });
      expect("server" in candidate).toBe(false);
      expect(candidate.signUp).toBe("signUp" in app ? app.signUp : undefined);
    }
  });

  it("names the configured server at an app's exact address instead of offering to add it", () => {
    const { apps: offers } = hostedAppOffers([http("my-whop", "https://mcp.whop.com/mcp/")], undefined);
    expect(offer(offers, "whop")).toMatchObject({ server: "my-whop" });
    expect("add" in offer(offers, "whop")).toBe(false);
  });

  it("does not take a look-alike for the app, and never offers a name already taken", () => {
    const { apps: offers } = hostedAppOffers([http("whop", "https://mcp.whop.com.evil.test/mcp"), http("whop-2", "https://mcp.whop.com/mcp?key=x")], undefined);
    expect(offer(offers, "whop")).toMatchObject({ add: { name: "whop-3", url: "https://mcp.whop.com/mcp" } });
    expect("server" in offer(offers, "whop")).toBe(false);
  });

  it("marks only the AdPlug endpoint that was added, though they all share one origin", () => {
    const { apps: offers } = hostedAppOffers([http("hubspot", "https://api.adplug.app/mcp/hubspot")], undefined);
    expect(offers.filter((candidate) => "server" in candidate).map((candidate) => [candidate.id, "server" in candidate && candidate.server]))
      .toEqual([["adplug-hubspot", "hubspot"]]);
    expect(offer(offers, "adplug")).toMatchObject({ add: { name: "adplug", url: "https://api.adplug.app/mcp" } });
  });

  it.each(["ja", "de", "xx"])("words each app in %s where its pack has the line, else in English", (language) => {
    const pack: Partial<Record<string, string>> = { ja, de }[language] ?? {};
    const { apps: offers } = hostedAppOffers([], language);
    for (const app of HOSTED_MCP_APPS.filter((row) => !("key" in row))) {
      expect([offer(offers, app.id).description, offer(offers, app.id).notice], `${language} ${app.id}`)
        .toEqual([pack[app.description] ?? en[app.description], pack[app.notice] ?? en[app.notice]]);
    }
    if (language === "ja") expect(offer(offers, "whop").description).toBe(ja["whop.description"]);
  });

  it("names each logo app's logo by key and sends each PNG once, only for the keys it names", () => {
    const { apps, logos } = hostedAppOffers([], undefined);
    for (const candidate of apps) {
      const app = HOSTED_MCP_APPS.find((row) => row.id === candidate.id)!;
      expect(candidate.logo, app.id).toBe("logo" in app.icon ? app.icon.logo : undefined);
    }
    const named = [...new Set(apps.flatMap((candidate) => (candidate.logo ? [candidate.logo] : [])))];
    expect(Object.keys(logos).sort()).toEqual(named.sort());
    expect(apps.filter((candidate) => candidate.logo === "adplug").length).toBeGreaterThan(1);
    for (const key of named) {
      const png = readFileSync(new URL(`../src/assets/${key}/logo.png`, import.meta.url)).toString("base64");
      expect(logos[key], key).toBe(`data:image/png;base64,${png}`);
    }
  });
});
