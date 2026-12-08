import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { distrustHomePrograms } from "../bot-box/program-trust.ts";
import { antigravityManagedRuntime } from "../engine-updates-host.ts";
import { compiledProgramOutsideApp } from "./antigravity-found-cli.ts";

const compiled = vi.hoisted(() => ({ any: false }));
vi.mock("./antigravity-found-cli.ts", async (original) => {
  const actual = await original<typeof import("./antigravity-found-cli.ts")>();
  return { ...actual, compiledProgramOutsideApp: async (...args: Parameters<typeof actual.compiledProgramOutsideApp>) => compiled.any || actual.compiledProgramOutsideApp(...args) };
});

const { foundAntigravityCli, resolveAntigravityRuntime } = await import("./antigravity-runtime.ts");

const WINDOWS = process.platform === "win32";
const scratch: string[] = [];
const folder = () => {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-found-"));
  scratch.push(directory);
  return directory;
};

afterEach(() => {
  compiled.any = false;
  distrustHomePrograms(null);
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A program named `name` in its own folder that answers `--version` with `version` and notes that it was started. */
function program(name: string, version: string) {
  const directory = folder(), started = join(directory, "started"), path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\ntouch ${JSON.stringify(started)}\necho ${JSON.stringify(version)}\n`);
  chmodSync(path, 0o755);
  return { directory, path, started };
}

describe("telling Google's CLI from the editor's launchers, by the file alone", () => {
  const MACH_O = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);

  it.skipIf(WINDOWS)("takes a compiled program, and never a script or a program inside an app", async () => {
    const directory = folder();
    for (const [name, bytes] of [["mach", MACH_O], ["elf", ELF]] as const) {
      writeFileSync(join(directory, name), bytes);
      expect(await compiledProgramOutsideApp(join(directory, name))).toBe(true);
    }
    writeFileSync(join(directory, "script"), "#!/bin/sh\necho 1.5.7\n");
    expect(await compiledProgramOutsideApp(join(directory, "script"))).toBe(false);
    const inApp = join(directory, "Antigravity.app", "Contents", "Resources", "app", "bin");
    mkdirSync(inApp, { recursive: true });
    writeFileSync(join(inApp, "agy"), MACH_O);
    expect(await compiledProgramOutsideApp(join(inApp, "agy"))).toBe(false);
    expect(await compiledProgramOutsideApp(join(directory, "missing"))).toBe(false);
  });

  it("takes a Windows program by its header", async () => {
    const directory = folder();
    writeFileSync(join(directory, "agy.exe"), Buffer.from("MZ\x90\0", "latin1"));
    writeFileSync(join(directory, "agy.cmd"), "@echo off\r\n");
    expect(await compiledProgramOutsideApp(join(directory, "agy.exe"), "win32")).toBe(true);
    expect(await compiledProgramOutsideApp(join(directory, "agy.cmd"), "win32")).toBe(false);
  });
});

describe.skipIf(WINDOWS)("the Antigravity CLI the person installed themselves", () => {
  it("runs every account with no path of its own while no copy of the app's is installed", async () => {
    compiled.any = true;
    const own = program("agy", "1.5.9");
    for (const cli of ["agy", undefined, "antigravity", "agy_acp_server"]) {
      await expect(resolveAntigravityRuntime(cli, { PATH: own.directory }, folder()))
        .resolves.toEqual({ executablePath: own.path, harnessPath: null, source: "path", version: "1.5.9" });
    }
  });

  it("is found under the archive's name too, and the first that serves wins over an older one earlier on PATH", async () => {
    compiled.any = true;
    const old = program("agy", "1.2.14"), current = program("antigravity", "1.5.9");
    await expect(foundAntigravityCli({ PATH: [old.directory, current.directory].join(delimiter) }))
      .resolves.toMatchObject({ executablePath: current.path, version: "1.5.9" });
  });

  it("says where an old one is and what to do, instead of saying nothing is installed", async () => {
    compiled.any = true;
    const old = program("agy", "1.2.14");
    await expect(resolveAntigravityRuntime(undefined, { PATH: old.directory }, folder()))
      .rejects.toThrow(`The Antigravity CLI at ${old.path} is 1.2.14; 1.5.1 or later is needed. Install it here, or update that one.`);
    const allowlisted = program("agy", "1.5.0");
    await expect(resolveAntigravityRuntime(undefined, { PATH: allowlisted.directory }, folder())).rejects.toThrow(/serves only editors on Google's allowlist/u);
  });

  it("asks a CLI again whose version it could not read, as a first start that ran out of time", async () => {
    compiled.any = true;
    const directory = folder(), tried = join(directory, "tried"), path = join(directory, "agy");
    writeFileSync(path, `#!/bin/sh\nif [ ! -f ${JSON.stringify(tried)} ]; then /usr/bin/touch ${JSON.stringify(tried)}; exit 1; fi\necho 1.5.9\n`);
    chmodSync(path, 0o755);
    await expect(foundAntigravityCli({ PATH: directory })).resolves.toBeNull();
    await expect(foundAntigravityCli({ PATH: directory })).resolves.toMatchObject({ executablePath: path, version: "1.5.9" });
  });

  it("never starts a script under its name, the editor's launcher", async () => {
    const launcher = program("agy", "1.5.9");
    await expect(resolveAntigravityRuntime(undefined, { PATH: launcher.directory }, folder())).rejects.toThrow(/^The Google Antigravity CLI is not installed yet\. Install it here\.$/u);
    expect(existsSync(launcher.started)).toBe(false);
  });

  it("is passed over, unstarted, in a folder the bots can write", async () => {
    compiled.any = true;
    const own = program("agy", "1.5.9");
    distrustHomePrograms(own.directory);
    await expect(foundAntigravityCli({ PATH: own.directory })).resolves.toBeNull();
    expect(existsSync(own.started)).toBe(false);
  });

  it("keeps the updater from installing a copy of its own while the person's serves", async () => {
    const wanted = (found: boolean) => antigravityManagedRuntime({ baseDir: folder(), cliFirst: true, foundCli: async () => found, latest: async () => null });
    await expect(wanted(true).older()).resolves.toBeNull();
    await expect(wanted(false).older()).resolves.toMatchObject({ first: true, channel: "native" });
  });
});
