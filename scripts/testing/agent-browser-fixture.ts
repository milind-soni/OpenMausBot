import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentBrowserIntegration, closeBrowserSession, prepareBrowserSessionState } from "../../server/browser-engine.ts";
import { relayCommand, relayPorts } from "../../server/browser-relay.ts";
import { BrowserSteps } from "../../server/browser-steps.ts";
import { BrowserRuntime, browserRuntimeEnv, type BrowserSpawnSpec, type BrowserTiming } from "../../server/browser-runtime.ts";
import { FixtureServer } from "../../server/browser/cdp/testing/fixtures.ts";
import { openGate, type EgressGate } from "../../server/browser/egress/gate.ts";
import { refusalFor } from "../../server/browser/egress/policy.ts";
import { RuntimeRouter, type ChromeEngine } from "../../server/browser/engines.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { ensureUiBrowser, UI_TOOLS_DIR } from "./control-omb-ui.ts";

const posix = process.platform !== "win32";

type Answer = { content: Array<{ type: string; text?: string }>; isError?: boolean };
export const textOf = (answer: Answer) => answer.content.map((part) => part.text ?? "").join("\n");

export async function startAgentBrowserFixture(onTiming?: (timing: BrowserTiming) => void) {
  let fx: FixtureServer;
  let home = "";
  let sockets = "";
  let spec: BrowserSpawnSpec;
  let runtime: BrowserRuntime;
  let gate: EgressGate | undefined;
  const session = `omb-script-${randomBytes(3).toString("hex")}`;

  async function close() {
    if (spec) await closeBrowserSession(spec.command, browserRuntimeEnv({ ...spec.env, AGENT_BROWSER_SESSION: session })).catch(() => false);
    await runtime?.closeAll();
    await fx?.close();
    await gate?.close();
    if (home) await removeTempDir(home);
    if (sockets) await removeTempDir(sockets);
  }

  try {
    const browser = await ensureUiBrowser(process.env, () => {}, UI_TOOLS_DIR);
    fx = await FixtureServer.start();
    home = mkdtempSync(join(tmpdir(), "omb-script-e2e-"));
    // Unix socket paths must stay short (macOS temp paths are long).
    sockets = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-sc-"));
    mkdirSync(join(home, "tmp"), { recursive: true });
    // Chrome on Windows opens no debugging port under a home without this folder.
    if (!posix) mkdirSync(join(home, "AppData", "Local"), { recursive: true });
    gate = await openGate({ decide: (destination, addresses) => refusalFor(destination, addresses, {
      host: "desktop", ownPort: () => false, botPort: async () => false, localNetwork: true, allowed: () => false,
    }) });
    const integration = agentBrowserIntegration({
      binaryPath: browser.binary, session, encryptionKey: randomBytes(32).toString("hex"), persistent: false, egressPort: gate.port,
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...(browser.chrome ? { AGENT_BROWSER_EXECUTABLE_PATH: browser.chrome } : {}) },
    });
    spec = { ...integration, env: { ...integration.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, "tmp"), AGENT_BROWSER_SOCKET_DIR: sockets } };
    await prepareBrowserSessionState(browser.binary, session, { env: spec.env, persistent: false });
    runtime = new BrowserRuntime({
      onTiming,
      steps: new BrowserSteps({ ports: relayPorts, evidence: null }),
      relayCommand: (value, name, command, timeoutMs) => relayCommand(value, name, command, timeoutMs),
      closeBrowser: (name, value) => closeBrowserSession(value.command, browserRuntimeEnv({ ...value.env, AGENT_BROWSER_SESSION: name })),
    });
    const router = new RuntimeRouter(runtime, {} as ChromeEngine);
    const call = (name: string, args: Record<string, unknown> = {}) => router.agentRpc(session, spec, "tools/call", { name, arguments: args }) as Promise<Answer>;
    const resetMouse = async () => {
      const result = await relayCommand(spec, session, { action: "mousemove", x: 4, y: 500 }, 2_000);
      if (!result.success) throw new Error("Could not reset the pointer.");
    };
    return { call, close, fx, resetMouse, router, runtime, session, spec };
  } catch (error) {
    await close();
    throw error;
  }
}
