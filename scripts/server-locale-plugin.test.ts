import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { serverLinesOnly, serverLocalePlugin } from "./server-locale-plugin.mjs";

const SERVER_LINES = fileURLToPath(new URL("../server/server-line-packs.ts", import.meta.url));

describe("the server's bundle of the language packs", () => {
  it("keeps only the lines the server writes", () => {
    expect(serverLinesOnly({ "server.reports.sent": "Sent", "chat.turnStopped": "Stopped", "serverish.key": "x", "suggestion.card.continue": "Continue", "suggestion.level.more": "More" }))
      .toEqual({ "server.reports.sent": "Sent", "suggestion.card.continue": "Continue" });
  });

  it("carries every language's server lines and none of the app's screens", async () => {
    const bundled = await build({
      entryPoints: [SERVER_LINES], bundle: true, write: false, platform: "node", format: "esm",
      // Measure the shipped format from scripts/bundle-server.mjs.
      target: "node20", minifyWhitespace: true, minifySyntax: true, lineLimit: 500,
      plugins: [serverLocalePlugin], logLevel: "silent",
    });
    const code = bundled.outputFiles[0]!.text;
    expect(code).toContain("An das MausBot-Team gesendet");
    expect(code).toContain("Sent to the MausBot team");
    expect(code).not.toContain("notice.openFailed");
    // The 21 filtered packs use about 1.39 MB. Including just the German screens adds over 0.4 MB.
    expect(code.length).toBeLessThan(1_400_000);
  });
});
