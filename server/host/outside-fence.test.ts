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

describe("what a confined turn reaches of OpenMausBot's own routes", () => {
  it("refuses what runs or starts something with no person deciding", () => {
    for (const path of ["vm-exec", "fill-login", "create-room", "computer/select", "phone/claim", "device/mcp", "pages/publish", "pages/unpublish", "request-credential", "request-sign-in", "threads/abc/close"]) {
      expect(outsideRouteRefused("POST", `/api/internal/${path}`), path).toBe(true);
    }
  });

  // A listed path a route no longer serves is an entry a confined turn is told it may reach, and then answers 404 from
  // the route table: the list must name what the server actually serves, so a removed route cannot linger here.
  it("lists only paths the server still serves", () => {
    const served = new Set(sources(ROOT).flatMap((file) => [...readFileSync(file, "utf8").matchAll(/\/api\/internal\/[a-z][a-z0-9/-]*[a-z0-9]/g)].map((match) => match[0])));
    const stale = [...OUTSIDE_FENCE_EXACT].map((entry) => entry.slice(entry.indexOf(" ") + 1)).filter((path) => !served.has(path));
    expect(stale, `listed in outside-fence.ts but served nowhere: ${stale.join(", ")}`).toEqual([]);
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
