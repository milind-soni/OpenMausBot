import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import en from "../src/locales/en.json";
import { HOSTED_MCP_APPS } from "../shared/hosted-mcp-apps.ts";
import { serverLinesOnly, serverLocalePlugin } from "./server-locale-plugin.mjs";

const SERVER_LINES = fileURLToPath(new URL("../server/server-line-packs.ts", import.meta.url));

describe("the server's bundle of the language packs", () => {
  it("keeps only the lines the server writes", () => {
    expect(serverLinesOnly({ "server.reports.sent": "Sent", "chat.turnStopped": "Stopped", "serverish.key": "x" })).toEqual({ "server.reports.sent": "Sent" });
  });

  it("keeps every hosted app's words, which the server sends phones", () => {
    const kept = serverLinesOnly(en);
    for (const app of HOSTED_MCP_APPS) expect([kept[app.description], kept[app.notice]], app.id).toEqual([en[app.description], en[app.notice]]);
    expect(kept["settings.title"]).toBeUndefined();
  });

  it("carries every language's server lines and none of the app's screens", async () => {
    const bundled = await build({ entryPoints: [SERVER_LINES], bundle: true, write: false, platform: "node", format: "esm", plugins: [serverLocalePlugin], logLevel: "silent" });
    const code = bundled.outputFiles[0]!.text;
    expect(code).toContain("An das MausBot-Team gesendet");
    expect(code).toContain("Sent to the MausBot team");
    expect(code).not.toContain("notice.openFailed");
    // About 70 KB of server lines and hosted apps' words per language (19 packs plus English), 1.43 MB in all. A pack
    // that leaked in whole adds 0.4 MB (German's screens) to 1 MB (English's), so it still goes past this.
    expect(code.length).toBeLessThan(1_550_000);
  });
});
