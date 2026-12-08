import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { appArmorProfile, BrowserHostError, diagnoseLaunchFailure, hostSetupOf, LIBRARIES_COMMAND, missingLibraries, sandboxBlocked, sandboxDisabled, SANDBOX_STEPS_URL, sandboxRefused, USERNS_RESTRICTION } from "./host-setup.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });

describe("host setup", () => {
  it("pins the AppArmor exemption to one root-owned executable", () => {
    const profile = appArmorProfile("/opt/OpenMausBot/resources/chrome/chrome");
    expect(profile).toContain("profile openmausbot-chrome /opt/OpenMausBot/resources/chrome/chrome flags=(unconfined)");
    expect(profile).toContain("userns,");
    for (const path of ["/opt/**/chrome", "/home/a/chrome", "relative/chrome", "/opt/a b/chrome"]) expect(() => appArmorProfile(path)).toThrow();
  });

  it("names the sandbox when Chrome says it has none, and never turns it off by itself", async () => {
    const diagnosis = await diagnoseLaunchFailure({ executable: "/opt/chrome", output: "[0101/000000.000:FATAL:zygote_host_impl_linux.cc] No usable sandbox! ...", platform: "darwin", exists: () => false });
    expect(diagnosis).toBeInstanceOf(BrowserHostError);
    expect(diagnosis?.kind).toBe("sandbox");
    expect(diagnosis?.message).toContain(SANDBOX_STEPS_URL);
    expect(diagnosis?.message).not.toMatch(/browser setup/);
    // The linked steps exist, and the viewer offers the same link and command.
    expect(readFileSync(new URL("../../../docs/deploy-vps.md", import.meta.url), "utf8")).toMatch(/^### Ubuntu 24\.04 browser sandbox$/m);
    expect(SANDBOX_STEPS_URL.endsWith("/docs/deploy-vps.md#ubuntu-2404-browser-sandbox")).toBe(true);
    const viewer = readFileSync(new URL("../../../src/lib/browser-stream-client.ts", import.meta.url), "utf8");
    expect(viewer).toContain(`"${SANDBOX_STEPS_URL}"`);
    expect(viewer).toContain(JSON.stringify(LIBRARIES_COMMAND));
    expect(LIBRARIES_COMMAND).toBe('sudo env "PATH=$PATH" openmausbot browser install --with-deps');
    expect(new BrowserHostError("libraries", ["libnss3.so"]).message).toContain(LIBRARIES_COMMAND);
    expect(await diagnoseLaunchFailure({ executable: "/opt/chrome", output: "something else", platform: "darwin" })).toBeNull();
    expect(sandboxDisabled({})).toBe(false);
    expect(sandboxDisabled({ OMB_BROWSER_SANDBOX: "0" })).toBe(true);
    expect(sandboxRefused("[0101/000000.000:FATAL:zygote_host_impl_linux.cc] No usable sandbox! ...")).toBe(true);
    expect(sandboxRefused("Failed to move to new namespace: Operation not permitted")).toBe(true);
    // Root alone is the container signature, not a blocked sandbox.
    expect(sandboxRefused("Running as root without --no-sandbox is not supported")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("gives a libraries command that finds an openmausbot installed only on the user's own PATH, under sudo's reset PATH", () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-libraries-command-"));
    folders.push(folder);
    const own = join(folder, "own-bin");
    const system = join(folder, "system-bin");
    mkdirSync(own);
    mkdirSync(system);
    const script = (name: string, body: string) => { writeFileSync(name, `#!/bin/sh\n${body}\n`); chmodSync(name, 0o755); };
    // sudo with Debian's secure_path: the command runs with a PATH that leaves out the user's own bin folder.
    script(join(system, "sudo"), `exec env -i PATH=/usr/bin:/bin "$@"`);
    script(join(own, "openmausbot"), `echo "ran $*"`);
    const output = execFileSync("/bin/sh", ["-c", LIBRARIES_COMMAND], { encoding: "utf8", env: { PATH: `${system}:${own}:/usr/bin:/bin` } });
    expect(output.trim()).toBe("ran browser install --with-deps");
    const message = new BrowserHostError("libraries", ["libnss3.so"]).message;
    expect(message).toContain("as the user that runs OpenMausBot");
    expect(message).toContain("root's home folder");
  });

  it("tells a container's operator how to run the browser without Chrome's sandbox, which cannot start there", async () => {
    const outputs = [
      // What Chrome prints as root, as in most containers (Railway, Docker's default user).
      "[1:1:1115/103658.971532:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:101] Running as root without --no-sandbox is not supported. See https://crbug.com/638180.",
      "[0101/000000.000:FATAL:zygote_host_impl_linux.cc] No usable sandbox! ...",
      "Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted",
    ];
    const inContainer = (path: string) => path === "/.dockerenv";
    for (const output of outputs) {
      const diagnosis = await diagnoseLaunchFailure({ executable: "/opt/chrome", output, platform: "darwin", exists: inContainer });
      expect(diagnosis?.kind).toBe("container");
      expect(diagnosis?.message).toBe("Chrome's sandbox can't start in this container. The operator can set OMB_BROWSER_SANDBOX=0 to run the browser without it and rely on the container's isolation, then restart OpenMausBot.");
    }
    // Root needs no container marker; a sandbox the host blocks elsewhere keeps the AppArmor steps.
    expect((await diagnoseLaunchFailure({ executable: "/opt/chrome", output: outputs[0]!, platform: "darwin", exists: () => false }))?.kind).toBe("container");
    expect((await diagnoseLaunchFailure({ executable: "/opt/chrome", output: outputs[1]!, platform: "darwin", exists: () => false }))?.kind).toBe("sandbox");
    // The diagnosis is found behind the errors that carry it to a viewer.
    const host = new BrowserHostError("container");
    expect(hostSetupOf(new Error("Chrome could not be started", { cause: new Error("launch", { cause: host }) }))).toBe(host);
    expect(hostSetupOf(new Error("Chrome could not be started"))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("asks the browser's own loader which libraries are missing, in the environment the browser launched with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-host-setup-test-"));
    folders.push(dir);
    const chrome = join(dir, "chrome");
    writeFileSync(chrome, `#!/bin/sh\nprintf '%s' "$HOME" > '${dir}/home'\necho "chrome: error while loading shared libraries: libnss3.so: cannot open shared object file" >&2\nexit 127\n`, { mode: 0o755 });
    const env = { PATH: "/usr/bin:/bin", HOME: "/home/someone" };
    expect(await missingLibraries(chrome, env)).toEqual(["libnss3.so"]);
    expect(readFileSync(join(dir, "home"), "utf8")).toBe("/home/someone");
    expect(await diagnoseLaunchFailure({ executable: chrome, output: "", platform: "linux", env })).toMatchObject({ kind: "libraries", libraries: ["libnss3.so"] });
  });

  it("sees a blocked sandbox only where user namespaces are restricted and no profile is installed", () => {
    const read = (path: string) => (path === USERNS_RESTRICTION ? "1\n" : "");
    expect(sandboxBlocked({ platform: "linux", read, exists: () => false })).toBe(true);
    expect(sandboxBlocked({ platform: "linux", read, exists: () => true })).toBe(false);
    expect(sandboxBlocked({ platform: "linux", read: () => "0", exists: () => false })).toBe(false);
    expect(sandboxBlocked({ platform: "darwin", read, exists: () => false })).toBe(false);
  });
});
