import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/state/store", () => ({ api: vi.fn() }));
import { api } from "@/state/store";
import { EMPTY_ONBOARDING, type OnboardingStatus } from "@/lib/onboarding";
import { CLOUD_INTRO, EARLIER_WHATS_NEW_NOTICE, GROK_MOVE_NOTICE, MODELGO_OFFER_NOTICE, PRODUCT_HUNT_NOTICE, PRODUCT_HUNT_UNTIL, TEAMS_NOTICE } from "@/lib/notices";
import { announcementHistory, announcementsReadAt, announcementsUnread, BUILT_IN_ANNOUNCEMENTS, firstListedVersion, markAnnouncementsRead, READ_BASELINE, readMark,
  rememberNoticeSeen, withDownloadedUpdate, type HistoryFacts, type PersonRecord } from "./announcement-history";
import type { ReleaseEntry } from "../../shared/release-notes";
import { announcementsReadAt as readMarkOf, newestReadMarkOnly, personalHints, teamPersonalHint } from "../../shared/cloud-hints";
import type { AnnouncementCard } from "../../shared/announcements";

const NOW = Date.parse("2026-11-18T10:00:00Z");
const desktopHere: HistoryFacts = { branded: false, organization: false, cloudSale: true, cloudCards: true, remote: false, team: false, canSave: true, sponsors: true, modelgo: true };
const record = (hintsSeen: string[] = []): OnboardingStatus => ({ ...EMPTY_ONBOARDING, completedAt: "2026-09-01", version: 1, hintsSeen });
const card = (id: string, extra: Partial<AnnouncementCard> = {}): AnnouncementCard => ({ id, kind: "product", title: `Card ${id}`, body: "Words",
  primary: { label: "Open", action: { open_url: "https://example.com" } }, ends: "2027-01-01T00:00:00Z", ...extra } as AnnouncementCard);
const ids = (facts: HistoryFacts, cards: AnnouncementCard[] = [], feedUpdatedAt: number | null = null) =>
  announcementHistory({ facts, cards, feedUpdatedAt, now: NOW }).map(item => item.id);

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.mocked(api).mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("the built-in announcements", () => {
  it("are one registry, each with its notice id, a date and its words, newest first, Teams at the top", () => {
    expect(ids(desktopHere)).toEqual([TEAMS_NOTICE, MODELGO_OFFER_NOTICE, GROK_MOVE_NOTICE, EARLIER_WHATS_NEW_NOTICE, PRODUCT_HUNT_NOTICE, CLOUD_INTRO]);
    for (const entry of BUILT_IN_ANNOUNCEMENTS) expect(Number.isFinite(Date.parse(entry.date)), entry.id).toBe(true);
    expect(BUILT_IN_ANNOUNCEMENTS.find(entry => entry.id === TEAMS_NOTICE)?.open).toEqual({ modal: "teams" });
  });

  it("list only what was for this person here, by each one's own rules", () => {
    expect(ids({ ...desktopHere, branded: true }), "a branded build: nothing").toEqual([]);
    expect(ids({ ...desktopHere, organization: true }), "an organization's desktop: only the sponsor offers it allows")
      .toEqual([MODELGO_OFFER_NOTICE]);
    expect(ids({ ...desktopHere, organization: null }), "while that is read, nothing else").toEqual([MODELGO_OFFER_NOTICE]);
    const browser: HistoryFacts = { ...desktopHere, cloudSale: false, cloudCards: false };
    expect(ids(browser), "a browser: no Cloud sales").toEqual([TEAMS_NOTICE, MODELGO_OFFER_NOTICE, GROK_MOVE_NOTICE]);
    const member: HistoryFacts = { ...browser, team: true, canSave: false, sponsors: false };
    expect(ids(member), "a Team Cloud's member: Teams alone").toEqual([TEAMS_NOTICE]);
    expect(ids({ ...member, canSave: true, sponsors: true }), "its admin: the sponsor offers too, never the Grok Bot move")
      .toEqual([TEAMS_NOTICE, MODELGO_OFFER_NOTICE]);
  });

  it("a notice id kept from an announcement since removed lists nothing and raises no dot", () => {
    const gone = "boat-credit-2026-11";
    const items = announcementHistory({ facts: desktopHere, cards: [], feedUpdatedAt: null, now: NOW });
    expect(items.map(item => item.id)).not.toContain(gone);
    storage.set(gone, "1");
    const kept: PersonRecord = { record: record([gone, readMark(NOW)]), desktopSeen: [gone] };
    expect(announcementsUnread(items, kept)).toBe(false);
  });

  it("an offer whose time is over is Ended; one still running is not", () => {
    const items = announcementHistory({ facts: desktopHere, cards: [], feedUpdatedAt: null, now: NOW });
    const ended = (id: string) => items.find(item => item.id === id)?.source === "built-in" && (items.find(item => item.id === id) as { ended: boolean }).ended;
    expect(NOW).toBeGreaterThan(PRODUCT_HUNT_UNTIL);
    expect(ended(PRODUCT_HUNT_NOTICE)).toBe(true);
    expect(ended(MODELGO_OFFER_NOTICE)).toBe(false);
  });

  it("a card from the file sits by its starts, else by when the file changed, among them", () => {
    const cards = [card("later", { starts: "2026-11-20T00:00:00Z" }), card("undated"), card("old", { starts: "2026-10-20T00:00:00Z" })];
    expect(ids(desktopHere, cards, Date.parse("2026-11-12T00:00:00Z")))
      .toEqual(["later", TEAMS_NOTICE, "undated", MODELGO_OFFER_NOTICE, GROK_MOVE_NOTICE, EARLIER_WHATS_NEW_NOTICE, "old", PRODUCT_HUNT_NOTICE, CLOUD_INTRO]);
  });
});

describe("the red dot", () => {
  const items = (cards: AnnouncementCard[] = []) => announcementHistory({ facts: desktopHere, cards, feedUpdatedAt: null, now: NOW });
  const person = (hints: string[] = [], desktopSeen: string[] = []): PersonRecord => ({ record: record(hints), desktopSeen });

  it("first run: everything up to the last announcement before Teams counts as read, so someone who used the app before has the dot for Teams alone", () => {
    expect(READ_BASELINE).toBe(Date.parse("2026-11-11"));
    expect(announcementsReadAt(person())).toBe(READ_BASELINE);
    expect(announcementsUnread(items(), person())).toBe(true);
    const withoutTeams = items().filter(item => item.id !== TEAMS_NOTICE);
    expect(announcementsUnread(withoutTeams, person()), "nothing older raises it").toBe(false);
  });

  it("goes once they saw the Teams popup, wherever it was recorded", () => {
    expect(announcementsUnread(items(), person([TEAMS_NOTICE]))).toBe(false);
    expect(announcementsUnread(items(), person([], [TEAMS_NOTICE])), "this desktop's record").toBe(false);
    storage.set(TEAMS_NOTICE, "1");
    expect(announcementsUnread(items(), person()), "this browser").toBe(false);
  });

  it("comes back for something newer than their last look that they have not seen", () => {
    const later = card("phone-app", { starts: "2026-11-25T00:00:00Z" });
    const read = person([TEAMS_NOTICE, readMark(Date.parse("2026-11-20T00:00:00Z"))]);
    expect(announcementsUnread(items(), read)).toBe(false);
    expect(announcementsUnread(items([later]), read)).toBe(true);
    expect(announcementsUnread(items([later]), person([TEAMS_NOTICE, readMark(Date.parse("2026-11-20T00:00:00Z")), "announcement:phone-app"])), "a card they closed").toBe(false);
  });

  it("the newest of the browser's, the desktop's and the place's record counts", () => {
    storage.set("omb.announcements.read-at", String(Date.parse("2026-11-19T00:00:00Z")));
    expect(announcementsReadAt(person([readMark(Date.parse("2026-11-18T00:00:00Z"))], [readMark(Date.parse("2026-11-21T00:00:00Z"))]))).toBe(Date.parse("2026-11-21T00:00:00Z"));
    expect(announcementsReadAt(person([readMark(Date.parse("2026-11-22T00:00:00Z"))]))).toBe(Date.parse("2026-11-22T00:00:00Z"));
  });
});

describe("releases", () => {
  const release = (version: string, date: string): ReleaseEntry => ({ version, date, sections: [{ title: "Fixes", items: ["Faster."] }] });
  const releases = [release("0.1.175", "2026-11-21T05:17:00Z"), release("0.1.173", "2026-11-19T23:52:37Z"), release("0.1.155", "2026-11-13T11:33:22Z")];
  const listed = (facts: HistoryFacts) => announcementHistory({ facts, cards: [card("later", { starts: "2026-11-20T00:00:00Z" })], feedUpdatedAt: null, now: NOW, releases });
  const read = (firstVersion: string | null, hints: string[] = [TEAMS_NOTICE]): PersonRecord => ({ record: record(hints), desktopSeen: [], firstVersion });

  it("sit in the same newest-first timeline by their dates; a branded build lists none", () => {
    const order = listed(desktopHere).map(item => item.id);
    expect(order.slice(0, 6)).toEqual(["release-0.1.175", "later", "release-0.1.173", TEAMS_NOTICE, "release-0.1.155", MODELGO_OFFER_NOTICE]);
    expect(order.at(-1)).toBe(CLOUD_INTRO);
    expect(listed({ ...desktopHere, branded: true }).some(item => item.source === "release")).toBe(false);
  });

  it("a downloaded update the list lacks gets a row on top from its own notes; one the list has keeps its own; none when branded", () => {
    const items = listed(desktopHere);
    const update = { version: "0.1.176", notes: release("0.1.176", "2026-11-22T00:00:00Z") };
    const withUpdate = withDownloadedUpdate(items, update, false, NOW);
    expect(withUpdate[0]).toMatchObject({ source: "release", id: "release-0.1.176", pending: true });
    expect(withUpdate[0]!.at).toBeGreaterThanOrEqual(items[0]!.at);
    expect(withDownloadedUpdate(items, { ...update, version: "0.1.175" }, false, NOW)).toBe(items);
    expect(withDownloadedUpdate(items, update, true, NOW)).toBe(items);
    expect(withDownloadedUpdate(items, null, false, NOW)).toBe(items);
  });

  it("raise the dot only after the version first listed here, and only when newer than the last look; a downloaded update's own row never does", () => {
    const items = listed(desktopHere).filter(item => item.id !== "later");
    expect(announcementsUnread(items, read("0.1.175")), "a new install is not told about every release before it").toBe(false);
    expect(announcementsUnread(items, read("0.1.173")), "the next release after it").toBe(true);
    expect(announcementsUnread(items, read("0.1.173", [TEAMS_NOTICE, readMark(Date.parse("2026-11-22T00:00:00Z"))])), "looked since").toBe(false);
    expect(announcementsUnread(items, read(null)), "nothing kept: releases never raise it").toBe(false);
    const pending = withDownloadedUpdate(items, { version: "0.1.176", notes: release("0.1.176", "2026-11-22T00:00:00Z") }, false, NOW);
    expect(announcementsUnread(pending, read("0.1.175"))).toBe(false);
  });

  it("the first version listed is kept from the first time, and is the running one when nothing can be kept", () => {
    expect(firstListedVersion("0.1.175")).toBe("0.1.175");
    expect(firstListedVersion("0.1.180")).toBe("0.1.175");
    storage.clear();
    expect(firstListedVersion("dev")).toBe("dev");
    expect(storage.size, "a dev build keeps nothing").toBe(0);
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    expect(firstListedVersion("0.1.180")).toBe("0.1.180");
  });
});

describe("opening Announcements and seeing a popup", () => {
  const desktop = { seen: vi.fn(async () => {}) };
  beforeEach(() => desktop.seen.mockClear());

  it("on a page of one's own: the place's record keeps one read mark, the newest, beside its other hints, and the desktop's record keeps it too", async () => {
    vi.mocked(api).mockResolvedValue({ saved: true });
    const saved = vi.fn();
    markAnnouncementsRead(NOW, record(["tour-finished", readMark(1)]), { team: false, desktop, saved });
    await Promise.resolve(); await Promise.resolve();
    expect(storage.get("omb.announcements.read-at")).toBe(String(NOW));
    expect(desktop.seen).toHaveBeenCalledWith(readMark(NOW));
    expect(vi.mocked(api).mock.calls).toEqual([["/api/config", { method: "PUT", body: JSON.stringify({ onboarding: { hintsSeen: ["tour-finished", readMark(NOW)] } }) }]]);
    expect(saved).toHaveBeenCalledWith({ saved: true });
    expect(announcementsReadAt({ record: undefined, desktopSeen: [] })).toBe(NOW);
  });

  it("on a Team Cloud: the person's own record, which members may write too, then the place's record read back", async () => {
    vi.mocked(api).mockImplementation(async path => (path === "/api/config" ? { onboarding: { hintsSeen: [readMark(NOW)] } } : { welcome: {} }));
    const saved = vi.fn();
    markAnnouncementsRead(NOW, record(["teams-2026-11b"]), { team: true, saved });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(vi.mocked(api).mock.calls).toEqual([["/api/me/welcome", { method: "PUT", body: JSON.stringify({ hints: [readMark(NOW)] }) }], ["/api/config"]]);
    expect(saved).toHaveBeenCalledWith({ onboarding: { hintsSeen: [readMark(NOW)] } });
    vi.mocked(api).mockClear();
    rememberNoticeSeen(TEAMS_NOTICE, record(), { team: true, desktop, saved });
    expect(vi.mocked(api).mock.calls[0]).toEqual(["/api/me/welcome", { method: "PUT", body: JSON.stringify({ hints: [TEAMS_NOTICE] }) }]);
    expect(storage.get(TEAMS_NOTICE)).toBe("1");
    expect(desktop.seen).toHaveBeenCalledWith(TEAMS_NOTICE);
  });

  it("a failed save leaves the browser's record, and nothing throws", async () => {
    vi.mocked(api).mockRejectedValue(new Error("offline"));
    expect(() => markAnnouncementsRead(NOW, record(), { team: false, saved: vi.fn() })).not.toThrow();
    await Promise.resolve();
    expect(storage.get("omb.announcements.read-at")).toBe(String(NOW));
  });
});

describe("a Team Cloud's personal record", () => {
  it("keeps the Teams popup and the read mark each person's own, the newest read mark only", () => {
    expect(teamPersonalHint(TEAMS_NOTICE)).toBe(true);
    expect(teamPersonalHint(readMark(NOW))).toBe(true);
    expect(teamPersonalHint("announcements-read-x")).toBe(false);
    expect(teamPersonalHint(GROK_MOVE_NOTICE), "other notices stay the team's").toBe(false);
    expect(newestReadMarkOnly(["a", readMark(5), readMark(9), "b", readMark(7)])).toEqual(["a", readMark(9), "b"]);
    expect(readMarkOf(["a"])).toBeNull();
    const own = [TEAMS_NOTICE, readMark(9)], team = ["tour-finished", TEAMS_NOTICE, readMark(3)];
    expect(personalHints(team, own, false), "a member reads the team's steps and their own marks").toEqual(["tour-finished", TEAMS_NOTICE, readMark(9)]);
    expect(personalHints(team, [], false), "nobody else's").toEqual(["tour-finished"]);
  });
});
