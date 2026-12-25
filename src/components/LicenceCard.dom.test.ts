// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SDK_PLAN_URL } from "@/lib/app-links";
import { setLocale } from "@/lib/i18n";
import { overSeats, readLicenceState, type LicenceState } from "@/lib/licence-state";
import { SettingsLook } from "./SettingsPrimitives";
import { LICENCE_PASTE_COMMAND, LicenceCard, LicenceRows, SeatLimitBanner } from "./LicenceCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATE: LicenceState = {
  valid: true, source: "file", renewed: false, plan: "business-server", seats: 20, expiresAt: "2026-12-31", expiresInDays: 34, graceEndsAt: "2027-01-14",
  graceDaysLeft: null, seatsUsed: 7, seatDomains: [], tenants: null, tenantsUsed: null, renewal: null, files: true, shown: true, connected: true,
};
/** GET /api/license for the SDK plan, as the server sends it. */
const SDK_ANSWER = {
  valid: true, source: "last-good", renewed: true, customer: "Example Ltd", plan: "sdk-company", seats: null, tenants: 25, features: ["whitelabel"],
  expiresAt: "2027-01-28", expiresInDays: 34, graceEndsAt: "2027-02-11", graceDaysLeft: null, notice: null, refreshedAt: "2026-12-25T06:00:00.000Z",
  refreshResult: "current", refreshDetail: null, seatsUsed: 2, seatDomains: [], tenantsUsed: 3, files: true, connected: false, shown: true,
};

let host: HTMLDivElement;
let root: Root;
const fetches: string[] = [];
let answer: unknown = STATE;

beforeEach(() => {
  setLocale("en");
  fetches.length = 0;
  answer = STATE;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    fetches.push(String(input));
    return Response.json(answer);
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const draw = (node: ReturnType<typeof createElement>) => act(() => root.render(createElement(SettingsLook.Provider, { value: true }, node)));
const text = () => host.textContent ?? "";
const row = (title: string) => [...host.querySelectorAll("[data-setting-row]")].find((element) => element.textContent?.startsWith(title));
const drawAnswer = (said: object) => draw(createElement(LicenceRows, { state: readLicenceState(said)! }));

describe("the licence card", () => {
  it("shows the plan, where the licence came from, seats used of seats, the renewal date and the paste line", () => {
    draw(createElement(LicenceRows, { state: STATE }));
    expect(text()).toContain("Business (self-hosted)");
    expect(text()).toContain("Connected to MausBot, which renews it automatically");
    expect(text()).toContain("7 of 20 used");
    expect(text()).toContain("Renews");
    expect(text()).toContain("December 31, 2026");
    expect(host.querySelector("code")?.textContent).toBe(LICENCE_PASTE_COMMAND);
    expect(host.querySelectorAll("input, select, [role=switch]")).toHaveLength(0);
  });

  it("names a pasted file, says when it expires, and counts the days of grace left once it has", () => {
    draw(createElement(LicenceRows, { state: { ...STATE, connected: false } }));
    expect(text()).toContain("From a licence file saved on this server (license.key)");
    expect(text()).toContain("Expires");
    draw(createElement(LicenceRows, { state: { ...STATE, connected: false, expiresInDays: -4, graceDaysLeft: 10 } }));
    expect(text()).toContain("Expired");
    expect(text()).toContain("10 days of grace left. Licensed features stop on January 14, 2027");
    draw(createElement(LicenceRows, { state: { ...STATE, valid: false, connected: false, graceDaysLeft: 0, source: "last-good" } }));
    expect(text()).toContain("Licensed features are off. Bots, data and sign-in keep working.");
    expect(text()).toContain("From the copy this server kept of its last licence");
    // A server that renews itself keeps its licence there for good: said as what it is, not as a fallback.
    draw(createElement(LicenceRows, { state: { ...STATE, connected: false, source: "last-good", renewed: true } }));
    expect(text()).toContain("From an automatic renewal, saved on this server (license.last-good)");
    expect(text()).not.toContain("From the copy");
  });

  it("says so when there is no licence, and when there is no seat limit", () => {
    draw(createElement(LicenceRows, { state: { ...STATE, valid: false, source: null, plan: null, seats: null, expiresAt: null, expiresInDays: null, graceEndsAt: null, connected: false } }));
    expect(text()).toContain("No licence");
    expect(text()).toContain("Add a licence by hand");
    draw(createElement(LicenceRows, { state: { ...STATE, seats: null } }));
    expect(text()).toContain("7 in use, no limit");
  });

  it("reads GET /api/license only when asked to, and shows nothing for a place that reads no licence files", async () => {
    draw(createElement(LicenceCard, { enabled: false }));
    await act(async () => {});
    expect(fetches).toEqual([]);
    expect(text()).toBe("");
    answer = { ...STATE, files: false };
    draw(createElement(LicenceCard, { enabled: true }));
    await act(async () => {});
    expect(fetches.some((url) => url.endsWith("/api/license"))).toBe(true);
    expect(text()).toBe("");
    expect(readLicenceState({ ...STATE, files: false })).toBeNull();
    // A free server install that never had a licence: no card either.
    answer = { ...STATE, valid: false, source: null, plan: null, seats: null, expiresAt: null, shown: false };
    draw(createElement(LicenceCard, { enabled: true }));
    await act(async () => {});
    expect(text()).toBe("");
    expect(readLicenceState(answer)).toBeNull();
  });
});

describe("the licence card on the SDK plan", () => {
  it("names the plan, counts the customers it covers and says it renews itself", () => {
    drawAnswer(SDK_ANSWER);
    expect(text()).toContain("MausBot SDK");
    expect(text()).not.toContain("sdk-company");
    expect(row("Customers")?.textContent).toBe("Customers3 of 25");
    expect(row("Seats")?.textContent).toBe("Seats2 in use, no limit");
    expect(row("Renews")?.textContent).toContain("January 28, 2027");
    expect(row("Expires")).toBeUndefined();
    drawAnswer({ ...SDK_ANSWER, tenantsUsed: null });
    expect(row("Customers")?.textContent).toBe("CustomersUp to 25");
  });

  it("says new customers wait once every place is taken, and where to ask for more", () => {
    for (const tenantsUsed of [25, 31]) {
      drawAnswer({ ...SDK_ANSWER, tenantsUsed });
      expect(row("Customers")?.textContent).toBe(`CustomersEvery place is taken, so new customers wait until there is room. Ask us for more${tenantsUsed} of 25`);
      expect(row("Customers")?.querySelector("a")?.getAttribute("href")).toBe(SDK_PLAN_URL);
    }
  });

  it("says only one customer may be served once the licence has lapsed, as the partner agreement does", () => {
    const lapsed = { ...SDK_ANSWER, valid: false, features: [], expiresInDays: -5, graceDaysLeft: 0 };
    drawAnswer(lapsed);
    expect(row("Customers")?.textContent).toBe("CustomersTheir bots still work, but without a licence you may serve only one customer. Renew it to serve the others.3");
    drawAnswer({ ...lapsed, tenantsUsed: 1 });
    expect(row("Customers")?.textContent).toBe("CustomersOne customer is free. More need the MausBot SDK plan. See the plan1");
    drawAnswer({ ...lapsed, tenantsUsed: 0 });
    expect(row("Customers")).toBeUndefined();
  });

  it("shows a customer on a server whose licence covers none, with where to get the plan, and otherwise no row", () => {
    const none = { ...SDK_ANSWER, valid: false, source: null, plan: null, tenants: null, expiresAt: null, expiresInDays: null, graceEndsAt: null, tenantsUsed: 1 };
    for (const said of [none, { ...SDK_ANSWER, plan: "business-server", seats: 20, tenants: null, tenantsUsed: 1 }]) {
      drawAnswer(said);
      expect(row("Customers")?.textContent).toBe("CustomersOne customer is free. More need the MausBot SDK plan. See the plan1");
      expect(row("Customers")?.querySelector("a")?.getAttribute("href")).toBe(SDK_PLAN_URL);
      for (const tenantsUsed of [0, null]) {
        drawAnswer({ ...said, tenantsUsed });
        expect(row("Customers")).toBeUndefined();
      }
    }
  });

  it("says what came of the last renewal, and that a licence without one expires", () => {
    drawAnswer({ ...SDK_ANSWER, refreshedAt: null, refreshResult: null });
    expect(row("Renews")).toBeDefined();
    drawAnswer({ ...SDK_ANSWER, refreshResult: "unreachable", refreshDetail: "fetch failed" });
    expect(row("Renews")?.textContent).toContain("This server keeps trying, and needs direct HTTPS access to cloud.openmausbot.com.");
    drawAnswer({ ...SDK_ANSWER, refreshResult: "refused", refreshDetail: "blocked" });
    expect(row("Expires")?.textContent).toContain("MausBot won't renew this licence. Check the payment in your MausBot account.");
    for (const said of [{ ...SDK_ANSWER, refreshResult: "off" }, { ...SDK_ANSWER, refreshResult: undefined }]) {
      drawAnswer(said);
      expect(row("Expires")?.textContent).toBe("ExpiresJanuary 28, 2027");
    }
  });
});

describe("the seat banner", () => {
  it("shows for an admin when more people can sign in than the plan has seats, and never otherwise", async () => {
    answer = { ...STATE, seatsUsed: 23 };
    draw(createElement(SeatLimitBanner, { enabled: true }));
    await act(async () => {});
    expect(host.querySelector("[data-seat-banner]")?.textContent).toBe(
      "This server counts 23 people, more than the 20 seats on its plan. New invites wait until seats are added from your MausBot account. Nobody is signed out.",
    );
    answer = { ...STATE, seatsUsed: 23, seatDomains: ["@acme.example", "@lab.acme.example"] };
    draw(createElement(SeatLimitBanner, { enabled: false }));
    draw(createElement(SeatLimitBanner, { enabled: true }));
    await act(async () => {});
    expect(host.querySelector("[data-seat-banner]")?.textContent).toContain(
      "Nobody is signed out. Anyone with an address at acme.example, lab.acme.example can still sign in, and counts once they have.",
    );
    expect(overSeats({ ...STATE, seatsUsed: 20 })).toBeNull();
    expect(overSeats({ ...STATE, seatsUsed: 23, valid: false })).toBeNull();
    expect(overSeats({ ...STATE, seatsUsed: 23, seats: null })).toBeNull();
    fetches.length = 0;
    draw(createElement(SeatLimitBanner, { enabled: false }));
    await act(async () => {});
    expect(host.querySelector("[data-seat-banner]")).toBeNull();
  });
});
