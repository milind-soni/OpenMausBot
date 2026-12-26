import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { HOST, testRoot } from "./cdp/testing/real-chrome.ts";
import { FixtureServer } from "./cdp/testing/fixtures.ts";
import { chromeHost, installedBrave } from "./chrome/resolve.ts";
import { ChromeEngine } from "./engines.ts";

const brave = process.env.OMB_BRAVE_E2E === "1" ? installedBrave(chromeHost({ dataDir: testRoot() })) : null;
if (process.env.OMB_BRAVE_E2E === "1" && !brave) throw new Error("OMB_BRAVE_E2E=1 but no installed Brave was found.");

describe.skipIf(!brave)("the bots' browser on the installed Brave", () => {
  it("opens, fills and clicks a page, and keeps a sign-in through a restart", async () => {
    const dataDir = mkdtempSync(join(testRoot(), "omb-brave-"));
    const fx = await FixtureServer.start();
    const engine = new ChromeEngine({ dataDir, host: HOST, egressPort: async () => null as unknown as number, egressNotice: () => null, idleMs: () => 600_000, log: () => {} });
    const target = { session: "brave", key: "bot:brave@brave" };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await engine.service.agentRpc(target, "tools/call", { name, arguments: args }) as { isError?: boolean; content: Array<{ text?: string }> };
      const text = result.content.map((part) => part.text ?? "").join("\n");
      expect(result.isError, text).not.toBe(true);
      return text;
    };
    try {
      engine.launcher.useBrowser("brave");
      const url = fx.page("/job", `<!doctype html><title>job</title><input id="n"><button onclick="document.cookie='signed=in; max-age=600'; document.querySelector('#o').textContent='Hello '+document.querySelector('#n').value">Go</button><p id="o"></p><script>document.querySelector('#o').textContent = document.cookie</script>`);
      await call("agent_browser_open", { url });
      expect(engine.launcher.describe()).toMatch(/^Brave \d+ \(chosen in Settings or by OMB_BOT_BROWSER\)$/);
      await call("agent_browser_fill", { selector: "#n", text: "Ada" });
      expect(await call("agent_browser_click", { selector: "button" })).toContain("Hello Ada");
      await engine.service.close(target.session);
      expect(await call("agent_browser_open", { url })).toContain("signed=in");
    } finally {
      await engine.close();
      await fx.close();
      await removeTempDir(dataDir);
    }
  }, hostTimeout(90_000));
});
