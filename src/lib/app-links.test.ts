import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/api", () => ({ api: fixture.api }));

import { openExternalLink, safeHttpUrl, teamAdminPage, teamPeoplePage } from "./app-links";

describe("safeHttpUrl", () => {
  it("answers only a web address, so a server cannot hand the page a javascript: link", () => {
    expect(safeHttpUrl("https://example.com/key")).toBe("https://example.com/key");
    expect(safeHttpUrl("http://127.0.0.1:4100/api/published-pages/x/")).toBe("http://127.0.0.1:4100/api/published-pages/x/");
    for (const refused of ["javascript:alert(1)", "data:text/html,<script></script>", "mailto:a@b.c", "//evil.example", "not a url", ""]) {
      expect(safeHttpUrl(refused)).toBeNull();
    }
  });
});

const PAGE = "abcdefghijklmnopqrstuvwxyz";
const LINK = `http://127.0.0.1:4100/api/published-pages/${PAGE}/`;

function desktop() {
  const opened: string[] = [];
  vi.stubGlobal("window", { ogb: { openExternal: async (url: string) => { opened.push(url); } }, open: vi.fn() });
  return opened;
}

afterEach(() => {
  vi.unstubAllGlobals();
  fixture.api.mockReset();
});

describe("opening a link from the desktop app", () => {
  it("opens an owner-only page's link with a one-time code, since the system browser is not signed in", async () => {
    const opened = desktop();
    fixture.api.mockResolvedValue({ url: `${LINK}?code=${"c".repeat(43)}` });
    await openExternalLink(LINK);
    expect(fixture.api).toHaveBeenCalledWith(`/api/published-pages/${PAGE}/open`, { method: "POST", body: "{}" });
    expect(opened).toEqual([`${LINK}?code=${"c".repeat(43)}`]);
  });

  it("keeps the link as it is when the server refuses, or answers for another address", async () => {
    const opened = desktop();
    fixture.api.mockRejectedValueOnce(new Error("Not found."));
    await openExternalLink(LINK);
    fixture.api.mockResolvedValueOnce({ url: `https://elsewhere.example/api/published-pages/${PAGE}/?code=x` });
    await openExternalLink(LINK);
    expect(opened).toEqual([LINK, LINK]);
  });

  it("asks nothing for any other link, including a file of the page", async () => {
    const opened = desktop();
    for (const url of ["https://example.com/", `${LINK}data.csv`, `${LINK}?period=1`, "not a url"]) await openExternalLink(url);
    expect(fixture.api).not.toHaveBeenCalled();
    expect(opened).toEqual(["https://example.com/", `${LINK}data.csv`, `${LINK}?period=1`, "not a url"]);
  });
});

describe("a link the server supplies", () => {
  it("is not built from a Cloud address that is not a web address", () => {
    for (const cloudPage of ["javascript:alert(1)", "data:text/html,<script></script>", "not a url"]) {
      expect(teamPeoplePage({ id: "team-1", cloudPage })).toBeNull();
      expect(teamAdminPage({ id: "team-1", cloudPage })).toBeNull();
    }
    expect(teamPeoplePage({ id: "team 1", cloudPage: "https://cloud.example/cloud/" })).toBe("https://cloud.example/cloud/team/team%201/people?do=invite");
    expect(teamAdminPage({ id: "team-1", cloudPage: "https://cloud.example/cloud" })).toBe("https://cloud.example/cloud/team/team-1");
  });

  it("is not handed to window.open in a browser unless it is a web address, an email draft or a note", async () => {
    const opened = vi.fn();
    vi.stubGlobal("window", { open: opened, location: { href: "http://127.0.0.1:4100/chat" } });

    await openExternalLink("javascript:alert(1)");
    await openExternalLink("data:text/html,<script></script>");
    await openExternalLink(" javascript:alert(1)");
    await openExternalLink("https://example.com/key");
    await openExternalLink("/api/published-pages/x/");
    await openExternalLink("mailto:a@b.c");

    expect(opened.mock.calls.map(([url]) => url)).toEqual(["https://example.com/key", "http://127.0.0.1:4100/api/published-pages/x/", "mailto:a@b.c"]);
    expect(opened).toHaveBeenCalledWith("https://example.com/key", "_blank", "noopener,noreferrer");
  });

  it("opens only an Obsidian note link in a browser, as the desktop app does, never another Obsidian action", async () => {
    const opened = vi.fn();
    vi.stubGlobal("window", { open: opened, location: { href: "http://127.0.0.1:4100/chat" } });
    const note = "obsidian://open?vault=botbrain&file=agents%2Fchief";
    await openExternalLink(note);
    await openExternalLink("obsidian://advanced-uri?vault=botbrain&commandid=editor%3Asave-file");
    await openExternalLink("obsidian://new?vault=botbrain&file=x&content=hi");
    await openExternalLink("obsidian://open?path=%2Fhome%2Fada%2Fsecret.md");
    await openExternalLink("obsidian://open?vault=botbrain&file=..%2Fsecret");
    expect(opened.mock.calls.map(([url]) => url)).toEqual([note]);
  });
});
