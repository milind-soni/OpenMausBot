import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { serverLinesOnly, serverLocalePlugin } from "./server-locale-plugin.mjs";

const SERVER_LINES = fileURLToPath(new URL("../server/server-line-packs.ts", import.meta.url));

describe("the server's bundle of the language packs", () => {
  it("keeps only the lines the server writes", () => {
    expect(serverLinesOnly({ "server.reports.sent": "Sent", "chat.turnStopped": "Stopped", "serverish.key": "x" })).toEqual({ "server.reports.sent": "Sent" });
  });

  it("carries every language's server lines and none of the app's screens", async () => {
    const bundled = await build({ entryPoints: [SERVER_LINES], bundle: true, write: false, platform: "node", format: "esm", plugins: [serverLocalePlugin], logLevel: "silent" });
    const code = bundled.outputFiles[0]!.text;
    expect(code).toContain("An das MausBot-Team gesendet");
    expect(code).toContain("Sent to the MausBot team");
    expect(code).not.toContain("notice.openFailed");
    // A guard against bundling whole packs (about 13 MB), not a budget for server lines: with Japanese complete the
    // bundle measured 1,009,824 characters (esbuild writes each CJK character as a six-character \u escape).
    expect(code.length).toBeLessThan(1_500_000);
  });
});
