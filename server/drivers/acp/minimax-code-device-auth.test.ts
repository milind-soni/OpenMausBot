// Every process here is an offline fake `mcode` in a disposable HOME: no real MiniMax Code, no MiniMax call, no credentials.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deviceSignInLink, deviceSignInPrompt, isDeviceSignInCode } from "../../../shared/device-sign-in.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { MinimaxCodeAgentDriver } from "./minimax-code.ts";

const CODE = "WDJB-MJHT";
const PAGE = `https://account.minimax.io/oauth2/device?user_code=${CODE}`;
// @minimax-ai/code 0.8.8's runTuiLogin: the complete link with the CLI's own tracking values, then the code.
const printed = (page: string, code = CODE) => `Open: ${page}\nCode: ${code}\nWaiting for authorization…\n`;

describe("MiniMax Code device prompt", () => {
  it("reads MiniMax's page and the code, keeping only the code of the page's query", () => {
    expect(deviceSignInPrompt("minimax", printed(`${PAGE}&client_surface=tui&download_source=mcode-internal`)))
      .toEqual({ authorizationUrl: PAGE, userCode: CODE });
    expect(deviceSignInPrompt("minimax", printed("https://account.minimax.cn/device")))
      .toEqual({ authorizationUrl: "https://account.minimax.cn/device", userCode: CODE });
  });

  it("waits for the code line to arrive whole", () => {
    expect(deviceSignInPrompt("minimax", `Open: ${PAGE}\nCode: WDJB-MJ`)).toBeNull();
  });

  it.each([
    "http://account.minimax.io/device",
    "https://minimax.io.evil.test/device",
    "https://evilminimax.io/device",
    "https://user@account.minimax.io/device",
    "https://account.minimax.io:8443/device",
    "https://account.minimax.io/device#token",
    "https://www.kimi.com/device",
  ])("never turns another page into a sign-in link: %s", (page) => {
    expect(deviceSignInPrompt("minimax", printed(page))).toBeNull();
    expect(deviceSignInLink("minimax", page, CODE)).toBeNull();
  });

  it("knows a code from other output", () => {
    expect(isDeviceSignInCode("minimax", CODE)).toBe(true);
    for (const line of ["Waiting for authorization…", "AB", ""]) expect(isDeviceSignInCode("minimax", line)).toBe(false);
  });
});

/** A stand-in for `mcode login --no-browser`: prints the prompt, then saves what `mcode login` leaves in its account
 * folder (FAKE_MODE=success) or fails as a declined sign-in would (FAKE_MODE=denied). */
const FAKE_MCODE = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const home = process.env.HOME;
const data = process.env.MINIMAX_DATA_DIR || join(home, ".minimax");
const args = process.argv.slice(2);
appendFileSync(join(home, "calls.jsonl"), JSON.stringify({ args, data }) + "\\n");
if (args[0] !== "login") process.exit(2);
const page = "${PAGE}&client_surface=tui";
process.stderr.write("Open: " + page + "\\nCode: ${CODE}\\nWaiting for authorization\\u2026\\n");
setTimeout(() => {
  if (process.env.FAKE_MODE === "denied") { process.stderr.write("access_denied token=secret\\n"); process.exit(1); }
  const folder = join(data, "auth", "prod", "en", "tui");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "auth.json"), "{}");
  process.exit(0);
}, 80);
`;

describe.skipIf(process.platform === "win32")("MiniMax Code sign-in from Settings", () => {
  let home: string;
  let instances: ProviderInstance[];
  const mcode = async (mode: string) => {
    const cli = join(home, "mcode.cjs");
    writeFileSync(cli, FAKE_MCODE);
    chmodSync(cli, 0o755);
    const instance = await MinimaxCodeAgentDriver.create({
      instanceId: "minimaxCode", displayName: "MiniMax Code", enabled: true,
      config: MinimaxCodeAgentDriver.decodeConfig({ cli }),
      environment: { HOME: home, USERPROFILE: home, FAKE_MODE: mode },
    });
    instances.push(instance);
    return instance;
  };
  const calls = () => readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-minimax-code-device-"));
    instances = [];
  });
  afterEach(async () => {
    await Promise.all(instances.map((instance) => instance.dispose()));
    await removeTempDir(home);
  });

  it("shows MiniMax's page and code instead of a terminal command, then confirms the sign-in a turn reads", async () => {
    const instance = await mcode("success");
    const start = await instance.startAuthentication!();
    expect(start).toMatchObject({ phase: "waiting", authorizationUrl: PAGE, userCode: CODE });
    await expect.poll(async () => (await instance.getAuthentication!(start.flowId!)).phase, { timeout: 5_000 }).toBe("succeeded");
    expect(existsSync(join(home, ".minimax", "auth", "prod", "en", "tui", "auth.json"))).toBe(true);
    // The app shows the link; the CLI never opens a browser on the machine running it.
    expect(calls()).toEqual([{ args: ["login", "--no-browser"], data: join(home, ".minimax") }]);
  });

  it("reports a declined sign-in in its own words, never the CLI's", async () => {
    const instance = await mcode("denied");
    const start = await instance.startAuthentication!();
    await expect.poll(async () => (await instance.getAuthentication!(start.flowId!)).phase, { timeout: 5_000 }).toBe("failed");
    const status = await instance.getAuthentication!(start.flowId!);
    expect(status.message).toBe("MiniMax sign-in was declined in the browser. Start sign-in again to try once more.");
    expect(status.message).not.toContain("secret");
  });

});
