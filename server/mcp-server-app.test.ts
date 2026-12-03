import { describe, expect, it } from "vitest";

import { CURATED_CONNECTOR_SLUGS } from "../shared/connector-curated.ts";
import { connectedMcpServerApp, knownMcpServerApp, signsInOnlyElsewhere } from "./mcp-server-app.ts";

describe("the connected app an MCP server stands for", () => {
  it.each([
    ["any name", "https://gmailmcp.googleapis.com/mcp/v1", "gmail"],
    ["any name", "https://calendarmcp.googleapis.com/mcp/v1", "googlecalendar"],
    ["Gmail-work", "https://gmailmcp.googleapis.com/mcp/v1", "gmail"],
    ["gmail", "https://mcp.example/gmail", "gmail"],
    ["Gmail_MCP", "https://mcp.example/", "gmail"],
    ["google-calendar", "https://mcp.example/", "googlecalendar"],
    ["googlecalendar-mcp", "https://mcp.example/", "googlecalendar"],
    ["gcal", "not a url", "googlecalendar"],
    ["any name", "https://api.cursor.com/rest-mcp/google-drive/mcp", "googledrive"],
    ["any name", "https://api.cursor.com/rest-mcp/google-sheets/mcp", "googlesheets"],
    ["any name", "https://API.cursor.com/rest-mcp/google-docs/mcp", "googledocs"],
    ["google-drive", "https://mcp.example/", "googledrive"],
    ["Google_Sheets", "https://mcp.example/", "googlesheets"],
    ["googledocs-mcp", "https://mcp.example/", "googledocs"],
  ])("knows %s at %s as %s", (name, url, slug) => {
    expect(knownMcpServerApp(name, url)?.slug).toBe(slug);
  });

  it.each([
    ["mail", "https://mail.example/mcp"],
    ["gmailer", "https://mail.example/mcp"],
    ["my-gmail", "https://mail.example/mcp"],
    ["Gmail-work", "https://mail.example/mcp"],
    ["gmail-filters", "https://mail.example/mcp"],
    ["gmail_to_notion", "https://mail.example/mcp"],
    ["gmail2", "https://mail.example/mcp"],
    ["gcal2notion", "https://cal.example/mcp"],
    ["calendar", "https://cal.example/mcp"],
    ["drive", "https://drivemcp.googleapis.com/mcp/v1"],
    ["anything", "https://gmailmcp.googleapis.com.example/mcp"],
    ["anything", "https://api.cursor.com/rest-mcp/google-slides/mcp"],
    ["anything", "https://api.cursor.com/other/google-drive/mcp"],
    ["anything", "https://api.cursor.com.example/rest-mcp/google-drive/mcp"],
    ["drive-sync", "https://mcp.example/"],
    ["google-docs-export", "https://mcp.example/"],
  ])("leaves %s at %s alone", (name, url) => {
    expect(knownMcpServerApp(name, url)).toBeNull();
  });

  it("names only apps the connected-apps catalog has", () => {
    for (const [name, url] of [["gmail", ""], ["gcal", ""], ["google-drive", ""], ["google-sheets", ""], ["google-docs", ""]] as const) {
      expect(CURATED_CONNECTOR_SLUGS).toContain(knownMcpServerApp(name, url)!.slug);
    }
  });

  it.each([
    ["granola", "https://mcp.granola.ai/mcp", ["granola_mcp"], "granola_mcp", "Granola"],
    ["meeting-notes", "https://mcp.granola.ai/mcp", ["granola_mcp"], "granola_mcp", "Granola"],
    ["notion", "https://mcp.notion.com/mcp", ["slack", "notion"], "notion", "Notion"],
    ["Linear-MCP", "https://tools.example/mcp", ["linear"], "linear", "Linear"],
    ["github", "https://foo.vercel.app/mcp", ["vercel", "github"], "github", "Github"],
    ["any name", "https://linear.app/mcp", ["linear"], "linear", "Linear"],
    ["meeting-notes", "https://mcp.granola.co.uk/mcp", ["granola_mcp"], "granola_mcp", "Granola"],
    ["meeting-notes", "https://granola.co.uk/mcp", ["granola_mcp"], "granola_mcp", "Granola"],
  ])("points %s at %s to the app connected in Apps it is named for or hosted by", (name, url, connected, slug, label) => {
    expect(connectedMcpServerApp(name, url, connected)).toEqual({ slug, label });
  });

  it.each([
    ["granola", "https://mcp.granola.ai/mcp", []],
    ["granola-sync", "https://sync.example/mcp", ["granola_mcp"]],
    ["my-notion", "https://tools.example/mcp", ["notion"]],
    ["notes", "http://127.0.0.1:3000/mcp", ["granola_mcp"]],
    ["", "not a url", ["granola_mcp"]],
    ["edge-tools", "https://abcd.supabase.co/functions/v1/mcp", ["supabase"]],
    ["notes", "https://notes.vercel.app/mcp", ["vercel"]],
    ["pages", "https://someone.github.io/mcp", ["github"]],
    ["notes", "http://granola.localhost:3000/mcp", ["granola_mcp"]],
    ["notes", "http://granola.local:3000/mcp", ["granola_mcp"]],
    ["deploys", "https://mcp.vercel.app/mcp", ["vercel"]],
    ["notes", "https://granola.vercel.app/mcp", ["granola_mcp"]],
    ["notes", "https://mcp.granola.vercel.app/mcp", ["granola_mcp"]],
    ["edge", "https://mcp.workers.dev/mcp", ["workers"]],
    ["notes", "https://mcp.granola.example.test/mcp", ["granola_mcp"]],
  ])("points %s at %s to no app when none connected matches", (name, url, connected) => {
    expect(connectedMcpServerApp(name, url, connected)).toBeNull();
  });

  it("knows which servers can sign in only elsewhere, whatever app they are for", () => {
    expect(signsInOnlyElsewhere("https://api.cursor.com/rest-mcp/google-slides/mcp")).toBe(true);
    expect(signsInOnlyElsewhere("https://api.cursor.com/rest-mcp/google-drive/mcp")).toBe(true);
    expect(signsInOnlyElsewhere("https://api.cursor.com/other/google-drive/mcp")).toBe(false);
    expect(signsInOnlyElsewhere("https://mcp.example/rest-mcp/google-drive/mcp")).toBe(false);
    expect(signsInOnlyElsewhere("not a url")).toBe(false);
  });
});
