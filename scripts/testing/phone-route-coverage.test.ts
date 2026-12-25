// Every server /api route is either open to paired phones (companion/src/routes.ts) or listed as desktop-only with a
// reason (companion/desktop-only-routes.ts). Without this, the default-deny allowlist closed each new desktop route to
// phones silently: 19 of the 20 paths the desktop started calling in the week after Dec 17, 2026.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_ONLY } from "../../companion/desktop-only-routes.ts";
import { denyReason } from "../../companion/src/routes.ts";
import {
  coverageMessage, phoneCoverage, serverApiRoutes, templateOfLiteral, templatesOfRegex, templatesOfSource,
} from "../server-api-routes.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
// One plain id and one UUID: the allowlist names some items (Vault, MCP sign-ins) by UUID only.
const SAMPLES = ["x1", "00000000-0000-4000-8000-000000000000"];

/** Whether a paired phone may call the template with some method. shortcut: method-blind, see server-api-routes.mjs. */
function openToPhones(template: string): boolean {
  return SAMPLES.some((sample) => {
    const path = template.replace(/\*$/, "x1").replaceAll(":", sample);
    return METHODS.some((method) => denyReason({ method, path, authenticated: true }) === null);
  });
}

describe("reading routes from the server's source", () => {
  it("turns a route pattern into the paths it serves", () => {
    expect(templatesOfRegex(String.raw`^\/api\/bots\/([\w-]+)\/(?:skills|history)$`)).toEqual(["/api/bots/:/skills", "/api/bots/:/history"]);
    expect(templatesOfRegex(String.raw`^\/api\/app-triggers\/([\w-]+)(?:\/(test))?$`)).toEqual(["/api/app-triggers/:/test", "/api/app-triggers/:"]);
    expect(templatesOfRegex(String.raw`^\/api\/instances\/(?!\.+\/)[\w.-]+\/install$`)).toEqual(["/api/instances/:/install"]);
    expect(templatesOfRegex(String.raw`^\/api\/teams(?:\/|$)`)).toEqual(["/api/teams/*", "/api/teams"]);
    expect(templatesOfRegex(String.raw`^\/api\/bots\/[\w-]+\/browser(?:\/.*)?$`)).toEqual(["/api/bots/:/browser/:", "/api/bots/:/browser"]);
  });

  it("reads a compared or built path, and leaves out what only looks like one", () => {
    expect(templateOfLiteral("/api/plan-usage")).toBe("/api/plan-usage");
    expect(templateOfLiteral("/api/sync/folders/${FOLDER}/staged")).toBe("/api/sync/folders/:/staged");
    expect(templateOfLiteral("/api/cloud/machines/push/")).toBe("/api/cloud/machines/push/*");
    expect(templateOfLiteral("/api/bots/<bot>")).toBeNull();
    expect(templateOfLiteral("/api/${name}")).toBeNull();
  });

  it("finds each kind of route check in a handler", () => {
    const source = [
      'if (path === "/api/plan-usage" && method === "GET") return;',
      "const m = /^\\/api\\/groups\\/([\\w-]+)\\/meetings$/.exec(path);",
      'const ROUTE = "/api/push/presence";',
      "await fetch(`/api/internal/what-changed?bot=${id}`);",
    ].join("\n");
    expect([...templatesOfSource(source)].sort()).toEqual(
      ["/api/groups/:/meetings", "/api/internal/what-changed", "/api/plan-usage", "/api/push/presence"],
    );
  });
});

describe("the coverage check", () => {
  const routes = new Map([
    ["/api/bots", ["server/index.ts"]],
    ["/api/team/people", ["server/routes/team-owners.ts"]],
    ["/api/plan-usage", ["server/routes/status.ts"]],
  ]);
  const isOpen = (template: string) => template === "/api/bots";

  it("names a new route, the file that serves it, and both ways to settle it", () => {
    const result = phoneCoverage(routes, isOpen, { "/api/team/*": "Team Cloud only" });
    expect(result.counts).toEqual({ open: 1, desktopOnly: 1 });
    const message = coverageMessage(result);
    expect(message).toContain("/api/plan-usage    (server/routes/status.ts)");
    expect(message).toContain("companion/src/routes.ts ALLOWED");
    expect(message).toContain('"/api/plan-usage": NOT_YET,');
  });

  it("refuses a route listed desktop-only that phones can already reach, and an entry that matches nothing", () => {
    const result = phoneCoverage(routes, isOpen, { "/api/bots": "x", "/api/team/*": "x", "/api/plan-usage": "x", "/api/gone": "x" });
    expect(result.unclassified).toEqual([]);
    const message = coverageMessage(result);
    expect(message).toContain("/api/bots (listed as /api/bots)");
    expect(message).toContain("remove them from companion/desktop-only-routes.ts:\n  /api/gone");
  });

  it("passes when every route has a side", () => {
    expect(coverageMessage(phoneCoverage(routes, isOpen, { "/api/team/*": "x", "/api/plan-usage": "x" }))).toBe("");
  });
});

it("gives every server route a side: open to paired phones, or desktop-only with a reason", () => {
  const routes = serverApiRoutes(ROOT);
  expect(routes.size).toBeGreaterThan(500);
  const result = phoneCoverage(routes, openToPhones, DESKTOP_ONLY);
  expect(coverageMessage(result)).toBe("");
});
