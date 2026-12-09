import { describe, expect, it } from "vitest";

import { containerRunArgs, type ContainerComputerStatus, type LocalVmTarget } from "./container-computer.ts";
import { createLocalVmUpdater, localVmUpdateNeed, vpsDesktopOutdated } from "./desktop-updates.ts";

const status = (over: Partial<ContainerComputerStatus>) => ({
  runtime: "docker", daemonUp: true, image: true, imageMatches: true, managed: true, container: "running",
  create_supported: true, ready: false, problem: null, ...over,
}) as ContainerComputerStatus;

describe("localVmUpdateNeed", () => {
  it("names the old desktops this release must update, and only those", () => {
    expect(localVmUpdateNeed(status({ imageMatches: false }), true)).toBe("recreate");
    expect(localVmUpdateNeed(status({ imageMatches: false, image: false }), false)).toBe("image");
    expect(localVmUpdateNeed(status({ container: "missing", image: false, imageMatches: false }), true)).toBe("image");
    // Nothing to update: a current desktop, a person who never used the VM, a container OpenMausBot did not make, no runtime.
    expect(localVmUpdateNeed(status({}), true)).toBeNull();
    expect(localVmUpdateNeed(status({ container: "missing", image: false, imageMatches: false }), false)).toBeNull();
    expect(localVmUpdateNeed(status({ managed: false, imageMatches: false }), true)).toBeNull();
    expect(localVmUpdateNeed(status({ daemonUp: false, imageMatches: false }), true)).toBeNull();
  });
});

describe("vpsDesktopOutdated", () => {
  it("is true only for this bot's own VPS container on an image this release no longer runs", () => {
    const old = { configured: true, daemonUp: true, container: "running", managed: true, imageMatches: false };
    expect(vpsDesktopOutdated(old)).toBe(true);
    expect(vpsDesktopOutdated({ ...old, imageMatches: true })).toBe(false);
    expect(vpsDesktopOutdated({ ...old, container: "missing" })).toBe(false);
    expect(vpsDesktopOutdated({ ...old, managed: false })).toBe(false);
    expect(vpsDesktopOutdated({ ...old, daemonUp: false })).toBe(false);
    expect(vpsDesktopOutdated(null)).toBe(false);
  });
});

describe("createLocalVmUpdater", () => {
  const target: LocalVmTarget = { key: "bot:abc", containerName: "openmausbot-computer-abc", workspaceDir: "/nonexistent", viewerPort: null, label: "abc" };
  const setup = (opts: { held?: () => boolean } = {}) => {
    let current = status({ imageMatches: false, image: false });
    const calls: string[] = [];
    let imageBusy = false;
    let provisionBusy = false;
    const lifecycleBusy = new Set<string>();
    const updater = createLocalVmUpdater({
      status: async () => current,
      act: async (action) => {
        calls.push(action);
        if (action === "pull") current = { ...current, image: true };
        if (action === "stop") current = { ...current, container: "stopped" };
        if (action === "remove") current = { ...current, container: "missing" };
        if (action === "run") current = { ...current, container: "running", imageMatches: true };
        return current;
      },
      keepSignIns: async () => { calls.push(`keep (lifecycle busy: ${lifecycleBusy.has(target.key)}, provision busy: ${provisionBusy})`); return "rescued"; },
      keepApps: async () => "none",
      imageBusy: { get: () => imageBusy, set: (busy) => { imageBusy = busy; } },
      provisionBusy: { get: () => provisionBusy, set: (busy) => { provisionBusy = busy; } },
      lifecycleBusy,
      inUse: () => opts.held?.() ?? false,
      updated: () => { calls.push("updated"); },
      workspaceExists: () => true,
      pollMs: 5,
    });
    return { updater, calls, lifecycle: lifecycleBusy, now: () => current };
  };

  it("builds the image, keeps the sign-ins inside the update's own fence, then remakes the desktop", async () => {
    const { updater, calls, lifecycle } = setup();
    expect(updater.observe(target, status({ imageMatches: false, image: false }))).toBe(true);
    await updater.sweep();
    expect(calls).toEqual(["pull", "keep (lifecycle busy: true, provision busy: true)", "remove", "run", "updated"]);
    expect(lifecycle.size).toBe(0);
    expect(updater.pending(target)).toBe(false);
  });

  it("waits while a turn holds the desktop, and starts the moment it is free", async () => {
    let held = true;
    const { updater, calls } = setup({ held: () => held });
    updater.observe(target, status({ imageMatches: false, image: false }));
    const running = updater.sweep();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toEqual(["pull"]);
    held = false;
    await running;
    expect(calls.at(-1)).toBe("updated");
  });

  it("tells a waiting turn plainly, and lets it stop", async () => {
    let held = true;
    const { updater } = setup({ held: () => held });
    updater.observe(target, status({ imageMatches: false, image: false }));
    const announced: string[] = [];
    let current = true;
    const waiting = updater.waitFor(target, { isCurrent: () => current, cancelled: () => new Error("stopped"), announce: (text) => announced.push(text) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    current = false;
    await expect(waiting).rejects.toThrow("stopped");
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatch(/^Updating this bot's desktop to the new version/);
    held = false;
  });

  it("says why the image build failed when its trace fills the room before the error", async () => {
    // podman build's error for the font step, cut short by a kill: the xtrace, then buildah's reason, quoting the whole step.
    const fontStep = [
      "install -d -m 0755 /usr/local/share/fonts",
      "curl -fsSL https://raw.githubusercontent.com/notofonts/noto-cjk/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf -o /usr/local/share/fonts/NotoSansCJKjp-Regular.otf",
      "echo '68a3fc98800b2a27b371f2fb79991daf3633bd89309d4ffaa6946fd587f375b5  /usr/local/share/fonts/NotoSansCJKjp-Regular.otf' | sha256sum -c -",
      "chmod 0644 /usr/local/share/fonts/NotoSansCJKjp-Regular.otf",
      "install -d -m 0755 /usr/local/share/licenses/noto-cjk",
      "curl -fsSL 'https://raw.githubusercontent.com/notofonts/noto-cjk/165c01b46ea533872e002e0785ff17e44f6d97d8/LICENSE' -o /usr/local/share/licenses/noto-cjk/OFL.txt",
      "echo '6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2  /usr/local/share/licenses/noto-cjk/OFL.txt' | sha256sum -c -",
      "fc-cache -f",
    ];
    const message = [
      "Command failed: podman build --force-rm -t localhost/openmausbot/cua-local-vm:driver-0.58.1-v10 /tmp/openmausbot-cua-image-WmpQDs",
      `+ ${fontStep[0]}`,
      `+ ${fontStep[1]}`,
      "container exited on killed",
      `Error: building at STEP "RUN set -eux;     ${fontStep.join(";     ")}": while running runtime: exit status 1`,
      "",
    ].join("\n");
    const cause = "Error: downloading desktop font: TLS certificate verification failed for raw.githubusercontent.com";
    const failures: Record<string, string> = {
      "bot:build": message,
      "bot:copy": "could not copy the desktop's Firefox profile: tar: short read.",
      "bot:fits": [`Command failed: ${"x".repeat(150)}`, cause, `Error: building at STEP "${"y".repeat(200)}"`].join("\n"),
      "bot:run": `Command failed: podman ${containerRunArgs("podman", "PASSWORDXYZ", target).join(" ")}\n`,
      "bot:newline": `Command failed: docker ${containerRunArgs("docker", "QZJXQZJX", { ...target, workspaceDir: "/tmp/omb\n/vm-home" }).join(" ")}\n`
        + "docker: Error response from daemon: invalid mount config.\n",
      "bot:masked": "Command failed: docker run -e VNC_PW=ab-cd_EF12 -p 1\ndocker: invalid env VNC_PW=ab-cd_EF12 here.\n",
    };
    const logs: string[] = [];
    for (const n of [60, 97, 98, 99, 100]) for (const m of [60, 97, 98, 99, 100]) {
      failures[`bot:${n}-${m}`] = [`Command failed: ${"h".repeat(150)}`, "q".repeat(150), ...Array(n % 7 + 1).fill("short line"), "a".repeat(n), "b".repeat(m)].join("\n");
    }
    const updater = createLocalVmUpdater({
      status: async () => status({ imageMatches: false, image: false }),
      act: async (_action, desktop) => { throw new Error(failures[desktop.key]); },
      keepSignIns: async () => "none",
      keepApps: async () => "none",
      imageBusy: { get: () => false, set: () => {} },
      provisionBusy: { get: () => false, set: () => {} },
      lifecycleBusy: new Set(),
      inUse: () => false,
      updated: () => {},
      workspaceExists: () => true,
      log: (line) => logs.push(line),
      pollMs: 5,
    });
    const old = status({ imageMatches: false, image: false });
    const failed = async (key: string) => {
      const desktop = { ...target, key };
      updater.observe(desktop, old);
      await updater.sweep();
      return { card: updater.describe(desktop, old).problem!, note: updater.kick(desktop) };
    };

    const build = await failed("bot:build");
    const failure = build.card.replace("This desktop could not be updated automatically: ", "");
    expect(failure).toMatch(/^Command failed: podman build /);
    expect(failure).toContain("\n…\ncontainer exited on killed\nError: building at STEP \"RUN set -eux;");
    expect(failure).toMatch(/while running runtime: exit status 1$/);
    for (const key of Object.keys(failures)) {
      expect((await failed(key)).card.replace("This desktop could not be updated automatically: ", "").length).toBeLessThanOrEqual(300);
    }
    expect(build.note).toContain(`could not be updated automatically (${failure})`);
    expect((await failed("bot:copy")).card).toBe("This desktop could not be updated automatically: could not copy the desktop's Firefox profile: tar: short read");
    const fits = await failed("bot:fits");
    expect(fits.card.split("\n")).toHaveLength(3);
    expect(fits.card).toContain(`\n${cause}\n`);
    const run = await failed("bot:run");
    expect(run.card).toMatch(/^This desktop could not be updated automatically: Command failed: podman run -d --name openmausbot-computer-abc /);
    expect(run.note).not.toContain("PASSWORDXYZ");
    const split = await failed("bot:newline");
    for (const shown of [split.card, split.note, logs.join("\n")]) expect(shown).not.toMatch(/QZJ|ZJX|JXQ|XQZ/);
    expect(split.card).toMatch(/^This desktop could not be updated automatically: Command failed: docker run /);
    expect(split.card).toMatch(/\ndocker: Error response from daemon: invalid mount config$/);
    expect((await failed("bot:masked")).card).toBe("This desktop could not be updated automatically: Command failed: docker run -e VNC_PW=«redacted 10 chars» -p 1\n"
      + "docker: invalid env VNC_PW=«redacted 10 chars» here");
  });
});
