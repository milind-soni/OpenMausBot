import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { serverLinesOnly, serverLocalePlugin } from "./server-locale-plugin.mjs";

const SERVER_LINES = fileURLToPath(new URL("../server/server-line-packs.ts", import.meta.url));

describe("the server's bundle of the language packs", () => {
  it("keeps only the lines the server writes", () => {
    expect(serverLinesOnly({ "server.reports.sent": "Sent", "chat.turnStopped": "Stopped", "serverish.key": "x", "suggestion.card.continue": "Continue", "suggestion.level.more": "More", "watch.card.sent": "Sent", "watch.other": "x" }))
      .toEqual({ "server.reports.sent": "Sent", "suggestion.card.continue": "Continue", "watch.card.sent": "Sent" });
  });

  it("carries every language's server lines and none of the app's screens", async () => {
    const bundled = await build({ entryPoints: [SERVER_LINES], bundle: true, write: false, platform: "node", format: "esm", plugins: [serverLocalePlugin], logLevel: "silent" });
    const code = bundled.outputFiles[0]!.text;
    expect(code).toContain("An das MausBot-Team gesendet");
    expect(code).toContain("Sent to the MausBot team");
    expect(code).not.toContain("notice.openFailed");
    // About 70 KB of server lines per language (20 packs plus English), 1.51 MB in all. A pack that leaked in whole adds
    // 0.4 MB (German's screens) to 1 MB (English's), so it still goes past this.
    expect(code.length).toBeLessThan(1_600_000);
  });
});
