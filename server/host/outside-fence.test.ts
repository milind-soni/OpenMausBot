import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { OUTSIDE_REFUSAL, OUTSIDE_FENCE_EXACT, outsideRouteRefused } from "./outside-fence.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Every product source under server/, as the Bot API fence test reads them: no test files, no fixtures, and not the
 * list itself, whose own text would otherwise be what proves every entry of it is served. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(join(dir, entry.name));
    if (!entry.name.endsWith(".ts") || entry.name.includes(".test.")) return [];
    return entry.name === "outside-fence.ts" ? [] : [join(dir, entry.name)];
  });
}

/** Where a route is served from: `server/index.ts`'s own internal block, `server/routes/`, `server/host/`, and the
 * modules `index.ts` dispatches inside that block. A driver that calls a route is not in here, so a removed handler
 * whose caller and allowlist entry both remain is still seen as stale. */
const SERVING = /server[\\/](index\.ts|routes[\\/]|host[\\/]|meetings[\\/]|saved-steps[\\/]|data[\\/]|bot-link[\\/]|app-trigger-host\.ts|read-and-draft\.ts|composio\.ts|connector-verdict\.ts|cloud-computer-tools\.ts|connector-proxy\.ts|email[\\/]|icloud-calendar[\\/]|hindsight[\\/])/;

/** The `/api\/internal\/…` paths the serving modules name, plus a prefix-and-action module's own paths. `overrides`
 * replaces one file's text, so a test can read the same scan with a handler's path renamed. */
function servedPaths(files: readonly string[], overrides: ReadonlyMap<string, string> = new Map()): Set<string> {
  const served = new Set<string>();
  for (const file of files) {
    const source = overrides.get(file) ?? readFileSync(file, "utf8");
    if (SERVING.test(file)) for (const match of source.matchAll(/["'](\/api\/internal\/[a-z0-9/-]*[a-z0-9])["']/g)) served.add(match[1]!);
    // `server/meetings/routes.ts` declares one prefix and switches on the action after it.
    if (!/server[\\/]meetings[\\/]/.test(file)) continue;
    const prefix = /PREFIX\s*=\s*["'](\/api\/internal\/[a-z0-9/-]+)["']/.exec(source)?.[1];
    if (!prefix) continue;
    for (const match of source.matchAll(/case\s+["']([a-z]+)["']/g)) served.add(`${prefix}${match[1]!}`);
  }
  return served;
}

const staleEntries = (served: ReadonlySet<string>): string[] =>
  [...OUTSIDE_FENCE_EXACT].map((entry) => entry.slice(entry.indexOf(" ") + 1)).filter((path) => !served.has(path));

describe("what a confined turn reaches of OpenMausBot's own routes", () => {
  it("refuses what runs or starts something with no person deciding", () => {
    for (const path of ["vm-exec", "fill-login", "create-room", "computer/select", "phone/claim", "device/mcp", "pages/publish", "pages/unpublish", "request-credential", "request-sign-in", "threads/abc/close"]) {
      expect(outsideRouteRefused("POST", `/api/internal/${path}`), path).toBe(true);
    }
  });

  // A listed path a route no longer serves is an entry a confined turn is told it may reach, and then answers 404 from
  // the route table: the list must name what the server actually serves, so a removed route cannot linger here.
  it("lists only paths the server still serves", () => {
    const stale = staleEntries(servedPaths(sources(ROOT)));
    expect(stale, `listed in outside-fence.ts but served nowhere: ${stale.join(", ")}`).toEqual([]);
  });

  // The drift this guards is a removed handler whose caller and allowlist entry both remain, so a scan that counted a
  // caller's request as a route would miss it. With the handler's own path renamed, its entry must look stale.
  it("sees a removed handler as stale even when a caller and the list still name it", () => {
    const files = sources(ROOT);
    const handler = files.find((file) => file.endsWith(join("routes", "usage.ts")))!;
    const renamed = readFileSync(handler, "utf8").replace('path === "/api/internal/tool-timing"', 'path === "/api/internal/tool-timing-moved"');
    expect(renamed).not.toBe(readFileSync(handler, "utf8"));
    expect(staleEntries(servedPaths(files, new Map([[handler, renamed]])))).toEqual(["/api/internal/tool-timing"]);
  });

  it("refuses a route nobody listed, and a listed path under another method", () => {
    expect(outsideRouteRefused("POST", "/api/internal/brand-new-route")).toBe(true);
    expect(outsideRouteRefused("GET", "/api/internal/coordinate-bots")).toBe(true);
    expect(outsideRouteRefused("DELETE", "/api/internal/memory")).toBe(true);
  });

  it("refuses the iCloud calendar, whose reads an engine may run without asking a person", () => {
    expect(outsideRouteRefused("POST", "/api/internal/icloudcalendar/mcp")).toBe(true);
  });

  it("keeps what finishes the work here, asks a person or carries the lineage", () => {
    expect(outsideRouteRefused("POST", "/api/internal/hook")).toBe(false);
    expect(outsideRouteRefused("GET", "/api/internal/tool-result")).toBe(false);
    expect(outsideRouteRefused("POST", "/api/internal/options-card")).toBe(false);
    expect(outsideRouteRefused("POST", "/api/internal/coordinate-bots")).toBe(false);
    expect(outsideRouteRefused("post", "/api/internal/connectors/mcp")).toBe(false);
    expect(outsideRouteRefused("POST", "/api/internal/mcp-http/server-a")).toBe(false);
  });

  it("speaks plainly and tells the bot to finish where it is", () => {
    expect(OUTSIDE_REFUSAL).toContain("came in from outside");
    expect(OUTSIDE_REFUSAL).toContain("Finish what you can in this conversation");
  });
});
