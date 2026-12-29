// Every subprocess here is a local fake script in a disposable HOME: no real provider, network or credentials.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { signInReasonOf } from "../../shared/sign-in-outcome.ts";
import { DeviceAuthController, deviceAuthInstanceSurface, type DeviceAuthOptions, type DeviceSignIn } from "./device-auth.ts";

const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME;
const args = process.argv.slice(2);
appendFileSync(join(home, 'calls.jsonl'), JSON.stringify({ args }) + '\\n');
if (args.join(' ') === 'logout') {
  writeFileSync(join(home, 'logout.pid'), String(process.pid));
  if (process.env.FAKE_AUTH_MODE === 'logout-fails') { console.error('error: could not remove credentials'); process.exit(1); }
  const had = existsSync(join(home, '.fake-provider', 'auth.json'));
  try { unlinkSync(join(home, '.fake-provider', 'auth.json')); } catch {}
  console.error(had ? 'Signed out' : 'Not signed in');
  process.exit(0);
}
if (args.join(' ') === 'login') {
  console.log('Visit https://app.devin.ai/auth/cli/continue?state=fixture-state&code_challenge=fixture to sign in, then copy the code and paste it below.');
  let typed = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { typed += chunk; });
  process.stdin.on('end', () => {
    writeFileSync(join(home, 'typed.txt'), typed);
    if (process.env.FAKE_AUTH_MODE === 'never-answers') return void setInterval(() => {}, 1000);
    if (typed.trim() !== 'fixture-token-good') { console.error('refused: ' + typed); process.exit(1); }
    mkdirSync(join(home, '.fake-provider'), { recursive: true });
    writeFileSync(join(home, '.fake-provider', 'auth.json'), '{}');
    process.exit(0);
  });
} else process.exit(4);
`;

/** Reads its code only from a terminal, asks that terminal two questions first, and draws its line again for every
 * character, as Devin's CLI does. */
const TERMINAL_FAKE = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME;
writeFileSync(join(home, 'login.pid'), String(process.pid));
if (!process.stdin.isTTY || process.argv.slice(2).join(' ') !== 'login') { console.error('Error: Failed to read code - user canceled'); process.exit(1); }
const page = 'https://app.devin.ai/auth/cli/continue?state=fixture-state&code_challenge=fixture';
const questions = [['\\x1b[?u\\x1b[c', '\\x1b[?1;2c'], ['\\x1b[?2004h\\x1b[6n', '\\x1b[1;1R']];
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\r\\nVisit \\x1b]8;;' + page + '\\x1b\\\\' + page + '\\x1b]8;;\\x1b\\\\ to sign in, then copy the code and paste it below.\\r\\n\\r\\n' + questions[0][0]);
let typed = '';
process.stdin.on('data', (chunk) => {
  typed += chunk;
  while (questions.length && typed.startsWith(questions[0][1])) {
    typed = typed.slice(questions.shift()[1].length);
    if (questions.length) process.stdout.write(questions[0][0]);
    else writeFileSync(join(home, 'reads-the-code'), '');
  }
  process.stdout.write('\\x1b[?2026h\\x1b[7A\\r\\x1b[?25h\\x1b[?2026l'.repeat(chunk.length));
  if (questions.length || !typed.includes('\\r')) return;
  writeFileSync(join(home, 'typed.txt'), typed);
  if (!typed.startsWith('fixture-token-good')) { process.stdout.write('Error: Failed to exchange code'); process.exit(1); }
  mkdirSync(join(home, '.fake-provider'), { recursive: true });
  writeFileSync(join(home, '.fake-provider', 'auth.json'), '{}');
  process.exit(0);
});
`;

function spec(logoutArgs?: readonly string[], overrides: Partial<DeviceSignIn> = {}): DeviceSignIn {
  return {
    provider: "kimi",
    product: "Fake",
    account: "Fake",
    homeEnv: "FAKE_PROVIDER_HOME",
    homeDir: ".fake-provider",
    loginArgs: ["login"],
    install: "install hint",
    failure: () => "Fake sign-in did not finish.",
    signedIn: (env) => existsSync(join(env.FAKE_PROVIDER_HOME || join(env.HOME || env.USERPROFILE || "", ".fake-provider"), "auth.json")),
    ...(logoutArgs ? { logoutArgs } : {}),
    ...overrides,
  };
}

describe("device sign-out without a status command", () => {
  let home: string;
  let cli: string;
  let controllers: DeviceAuthController[];
  const create = (logoutArgs?: readonly string[], mode?: string, overrides: Partial<DeviceSignIn> = {}) => {
    const controller = new DeviceAuthController(spec(logoutArgs, overrides), {
      cli, terminateTimeoutMs: 50,
      environment: () => ({
        ...process.env, HOME: home, USERPROFILE: home, FAKE_PROVIDER_HOME: join(home, ".fake-provider"),
        ...(mode ? { FAKE_AUTH_MODE: mode } : {}),
      }),
    });
    controllers.push(controller);
    return controller;
  };
  const calls = () => existsSync(join(home, "calls.jsonl"))
    ? readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[] })
    : [];
  const signedIn = () => {
    mkdirSync(join(home, ".fake-provider"), { recursive: true });
    writeFileSync(join(home, ".fake-provider", "auth.json"), "{}", { mode: 0o600 });
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-device-signout-"));
    cli = join(home, "fake-provider.mjs");
    writeFileSync(cli, FAKE, { mode: 0o700 });
    chmodSync(cli, 0o700);
    controllers = [];
  });
  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.dispose()));
    await removeTempDir(home);
  });

  it("reads the stored sign-in through the spec, runs the CLI's logout, and confirms it is gone", async () => {
    signedIn();
    const controller = create(["logout"]);
    await controller.signOut();
    expect(existsSync(join(home, ".fake-provider", "auth.json"))).toBe(false);
    expect(calls().map((call) => call.args)).toEqual([["logout"]]);
    await controller.signOut();
    expect(calls().map((call) => call.args)).toEqual([["logout"]]);
  });

  it("returns without running the logout when nothing is signed in", async () => {
    const controller = create(["logout"]);
    await controller.signOut();
    expect(calls()).toEqual([]);
  });

  it("says plainly when the CLI could not remove the sign-in", async () => {
    signedIn();
    const controller = create(["logout"], "logout-fails");
    await expect(controller.signOut()).rejects.toThrow("Fake could not remove the sign-in on this server.");
    expect(existsSync(join(home, ".fake-provider", "auth.json"))).toBe(true);
  });

  it("stays unavailable for a provider without a logout command", async () => {
    signedIn();
    await expect(create(undefined).signOut()).rejects.toThrow("Signing out of Fake is not available from here.");
    expect(calls()).toEqual([]);
  });

  it("removes the stored sign-in without a CLI command when the spec removes credentials itself", async () => {
    signedIn();
    const controller = create(undefined, undefined, { removeCredentials: (env) => {
      unlinkSync(join(env.FAKE_PROVIDER_HOME || join(env.HOME || env.USERPROFILE || "", ".fake-provider"), "auth.json"));
    } });
    await controller.signOut();
    expect(existsSync(join(home, ".fake-provider", "auth.json"))).toBe(false);
    expect(calls()).toEqual([]);
  });

  it("refuses to sign out when the sign-in cannot be read, instead of reporting a removal that never happened", async () => {
    signedIn();
    const controller = create(undefined, undefined, {
      removeCredentials: () => unlinkSync(join(home, ".fake-provider", "auth.json")),
      signInState: () => "unknown",
    });
    await expect(controller.signOut()).rejects.toThrow("Fake did not confirm a Fake sign-in.");
    expect(existsSync(join(home, ".fake-provider", "auth.json"))).toBe(true);
  });
});

describe("a sign-in finished by pasting back what its page ended on", () => {
  const GOOD = "fixture-token-good", BAD = "fixture-token-refused";
  const PASTED: Partial<DeviceSignIn> = {
    provider: "devin",
    pastedBack: { line: (pasted) => /^fixture-token-\S+$/.test(pasted.trim()) ? pasted.trim() : null, refused: "That is not a Fake token." },
  };
  let home: string;
  let controllers: DeviceAuthController[];
  const create = (options: Partial<DeviceAuthOptions> & { mode?: string } = {}, overrides: Partial<DeviceSignIn> = PASTED) => {
    const { mode, ...rest } = options;
    const controller = new DeviceAuthController(spec(undefined, overrides), {
      cli: join(home, "fake-provider.mjs"), terminateTimeoutMs: 50,
      environment: () => ({ ...process.env, HOME: home, USERPROFILE: home, FAKE_PROVIDER_HOME: join(home, ".fake-provider"), ...(mode ? { FAKE_AUTH_MODE: mode } : {}) }),
      ...rest,
    });
    controllers.push(controller);
    return controller;
  };
  const started = async (controller: DeviceAuthController) => (await controller.start()).flowId!;
  const refusal = (sent: Promise<void>) => sent.then(() => null, (error: Error) => error);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-paste-back-"));
    writeFileSync(join(home, "fake-provider.mjs"), FAKE, { mode: 0o700 });
    controllers = [];
  });
  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.dispose()));
    await removeTempDir(home);
  });

  it("shows the page, hands the login command one line, and is signed in once it took it", async () => {
    let refreshed = 0;
    const controller = create({ onAuthenticated: async () => { refreshed++; } });
    const start = await controller.start();
    expect(start).toMatchObject({ phase: "waiting", authorizationUrl: "https://app.devin.ai/auth/cli/continue?state=fixture-state&code_challenge=fixture" });
    expect(start.userCode).toBeUndefined();
    await controller.complete(start.flowId!, `  ${GOOD}\n`);
    expect(readFileSync(join(home, "typed.txt"), "utf8")).toBe(`${GOOD}\n`);
    expect((await controller.get(start.flowId!)).phase).toBe("succeeded");
    expect(refreshed).toBe(1);
  });

  it("keeps the sign-in open after something that is no token, which the login command never sees", async () => {
    const controller = create();
    const flowId = await started(controller);
    const error = await refusal(controller.complete(flowId, "my password"));
    expect(error?.message).toBe("That is not a Fake token.");
    expect(signInReasonOf(error)).toBe("wrong_code");
    expect((await controller.get(flowId)).phase).toBe("waiting");
    await controller.complete(flowId, GOOD);
    expect(readFileSync(join(home, "typed.txt"), "utf8")).toBe(`${GOOD}\n`);
  });

  it("ends a sign-in the provider refused, and never repeats what was pasted", async () => {
    const controller = create();
    const flowId = await started(controller);
    const error = await refusal(controller.complete(flowId, BAD));
    expect(error?.message).toBe("Fake sign-in did not finish.");
    const status = await controller.get(flowId);
    expect(status.phase).toBe("failed");
    expect(JSON.stringify([status, error, error?.message])).not.toContain(BAD);
    expect((await refusal(controller.complete(flowId, GOOD)))?.message).toContain("no longer available");
  });

  it("takes one paste at a time, and a cancel settles the one being checked", async () => {
    const controller = create({ mode: "never-answers" });
    const flowId = await started(controller);
    const first = refusal(controller.complete(flowId, GOOD));
    expect((await refusal(controller.complete(flowId, GOOD)))?.message).toContain("already checking");
    await controller.cancel();
    expect((await first)?.message).toBe("Fake sign-in cancelled.");
    expect((await controller.get(flowId)).phase).toBe("cancelled");
  });

  it("gives up on a login command that never answers the paste", async () => {
    const controller = create({ mode: "never-answers", completeTimeoutMs: 50 });
    const flowId = await started(controller);
    const error = await refusal(controller.complete(flowId, GOOD));
    expect(error?.message).toContain("did not finish the sign-in in time");
    expect((await controller.get(flowId))).toMatchObject({ phase: "failed", reason: "timed_out" });
  });

  it("refuses another flow's id, and offers no paste for a sign-in without one", async () => {
    const controller = create();
    await started(controller);
    expect((await refusal(controller.complete("another-flow", GOOD)))?.message).toContain("no longer available");
    expect(deviceAuthInstanceSurface(controller, spec(undefined, PASTED))).toHaveProperty("completeAuthentication");
    expect(deviceAuthInstanceSurface(controller, spec())).not.toHaveProperty("completeAuthentication");
  });

  describe.runIf(process.platform === "linux")("for a login command that reads only from a terminal", () => {
    const IN_TERMINAL: Partial<DeviceSignIn> = { ...PASTED, pastedBack: { ...PASTED.pastedBack!, terminal: true } };
    const cli = () => join(home, "it's a provider.mjs");
    /** A person takes far longer to sign in on the page than the command takes to be ready for the code. */
    const startedAndReady = async (controller: DeviceAuthController) => {
      const start = await controller.start();
      await expect.poll(() => existsSync(join(home, "reads-the-code"))).toBe(true);
      return start;
    };
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    beforeEach(() => writeFileSync(cli(), TERMINAL_FAKE, { mode: 0o700 }));

    it("gives it one, answers what it asks, and hands over a long code whole", async () => {
      const long = GOOD.padEnd(2_000, "x");
      const controller = create({ cli: cli() }, IN_TERMINAL);
      const start = await startedAndReady(controller);
      expect(start).toMatchObject({ phase: "waiting", authorizationUrl: "https://app.devin.ai/auth/cli/continue?state=fixture-state&code_challenge=fixture" });
      await controller.complete(start.flowId!, long);
      expect(readFileSync(join(home, "typed.txt"), "utf8")).toBe(`${long}\r`);
      expect((await controller.get(start.flowId!)).phase).toBe("succeeded");
    });

    it("ends a refused sign-in with its fixed sentence", async () => {
      const controller = create({ cli: cli() }, IN_TERMINAL);
      const error = await refusal(controller.complete((await startedAndReady(controller)).flowId!, BAD));
      expect(error?.message).toBe("Fake sign-in did not finish.");
    });

    it("leaves nothing running after a cancel", async () => {
      const controller = create({ cli: cli() }, IN_TERMINAL);
      await started(controller);
      const pid = Number(readFileSync(join(home, "login.pid"), "utf8"));
      expect(alive(pid)).toBe(true);
      await controller.cancel();
      await expect.poll(() => alive(pid)).toBe(false);
    });

    it("says when the provider's program is not there", async () => {
      await expect(create({ cli: "omb-no-such-provider" }, IN_TERMINAL).start()).rejects.toThrow("Fake is not installed on this server. install hint");
    });
  });
});
