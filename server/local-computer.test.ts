import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DRIVER_FILE_IDENTITY_KEYS,
  REQUIRED_LINUX_TOOLS,
  cuaUnavailableReason,
  decodeCuaConnection,
  decodeLinuxDescriptor,
  gatedLocalComputer,
  readCuaConnection,
  validateLinuxDescriptorRuntime,
} from "./local-computer.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

const require = createRequire(import.meta.url);
const { DRIVER_FILE_IDENTITY_KEYS: ELECTRON_DRIVER_FILE_IDENTITY_KEYS } = require(
  "../electron/cua-linux.cjs",
);
const { REQUIRED_TOOLS: ELECTRON_REQUIRED_TOOLS } = require("../electron/cua-linux-runtime.cjs");

function linuxDescriptor(userData: string, { session = "x11" }: { session?: "x11" | "wayland" } = {}) {
  const binary = join(userData, "cua-driver");
  const socket = join(userData, "runtime", "driver.sock");
  writeFileSync(binary, "fake", { mode: 0o700 });
  const stat = statSync(binary, { bigint: true });
  const fileIdentity = {
    dev: String(stat.dev),
    ino: String(stat.ino),
    uid: String(stat.uid),
    gid: String(stat.gid),
    mode: String(stat.mode),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
  return {
    schemaVersion: 1,
    mode: session === "wayland" ? "linux-wayland-gnome-supervised" : "linux-x11-supervised",
    platform: "linux",
    session,
    ...(session === "wayland" ? { compositor: "gnome-mutter" } : {}),
    enabled: true,
    status: "ready",
    ownerPid: process.pid,
    generation: "01234567-89ab-cdef-0123-456789abcdef",
    driver: {
      path: binary,
      version: "0.63.3",
      source: "environment",
      manifestSchema: "1",
      fileIdentity,
    },
    daemon: {
      socketPath: socket,
      pid: process.pid,
      contractVersion: "0.9.0",
      toolsListSchemaVersion: "1",
      capabilityVersion: "1",
      mcpProtocolVersion: "2025-06-18",
    },
    mcp: {
      command: binary,
      args: ["mcp", "--embedded", "--socket", socket],
      env: {
        CUA_DRIVER_EMBEDDED: "1",
        CUA_DRIVER_HOST_BUNDLE_ID: "com.openmausbot.app",
        CUA_DRIVER_RS_UPDATE_CHECK: "false",
        CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
        ...(session === "wayland" ? { CUA_DRIVER_RS_ENABLE_WAYLAND: "1" } : {}),
      },
    },
    toolNames: ["click", "get_window_state", "list_apps", "type_text"],
    doctorWarnings: [],
  };
}

describe("local computer descriptor contract", () => {
  it("wraps only the transport while preserving descriptor identity and original driver environment", () => {
    const connection = {
      command: "/trusted/cua-driver", args: ["mcp", "--socket", "/trusted/driver.sock"],
      env: { CUA_DRIVER_EMBEDDED: "1", DISPLAY: ":4" },
      platform: "linux" as const, scope: "local-computer" as const, generation: "fixture-generation",
    };
    const gated = gatedLocalComputer(connection, { url: "http://127.0.0.1:1234/control", token: "fixture-token" });
    expect(gated).toMatchObject({ command: process.execPath, args: ["--experimental-strip-types", SPAWNED_PROXIES.localComputer], platform: "linux", scope: "local-computer", generation: connection.generation });
    expect(gated.env).toEqual({ ...connection.env, ELECTRON_RUN_AS_NODE: "1", OMB_CUA_COMMAND: connection.command, OMB_CUA_ARGS: JSON.stringify(connection.args), OMB_CUA_PLATFORM: "linux", OMB_CONTROL_URL: "http://127.0.0.1:1234/control", OMB_CONTROL_TOKEN: "fixture-token", OMB_COMPUTER_JOURNAL: "0" });
    expect(gated.args.join(" ")).not.toContain("fixture-token");
    expect(connection.env).not.toHaveProperty("OMB_CONTROL_TOKEN");
  });
  it("records computer calls for saved steps only when the mount asks", () => {
    const connection = { command: "/trusted/cua-driver", args: ["mcp"], env: { OMB_COMPUTER_JOURNAL: "1" }, platform: "darwin" as const, scope: "local-computer" as const };
    const control = { url: "http://127.0.0.1:1234/control", token: "fixture-token" };
    expect(gatedLocalComputer({ ...connection, env: {} }, control, true).env.OMB_COMPUTER_JOURNAL).toBe("1");
    expect(gatedLocalComputer({ ...connection, env: {} }, control).env.OMB_COMPUTER_JOURNAL).toBe("0");
    expect(gatedLocalComputer(connection, control, false).env.OMB_COMPUTER_JOURNAL).toBe("0");
  });
  it("owns the helper's Node mode even when the daemon environment disagrees", () => {
    const gated = gatedLocalComputer({ command: "/trusted/cua-driver", args: ["mcp"], env: { ELECTRON_RUN_AS_NODE: "0" }, platform: "darwin", scope: "local-computer" }, { url: "http://127.0.0.1:1234/control", token: "fixture-token" });
    expect(gated.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });
  it("stays synchronized with the Electron producer", () => {
    expect(DRIVER_FILE_IDENTITY_KEYS).toEqual([...ELECTRON_DRIVER_FILE_IDENTITY_KEYS]);
    expect(REQUIRED_LINUX_TOOLS).toEqual([...ELECTRON_REQUIRED_TOOLS]);
  });
});

const temporaryDirectories: string[] = [];

function privateUserData(name: string) {
  const base = process.platform === "win32" ? tmpdir() : realpathSync("/tmp");
  const root = mkdtempSync(join(base, "omb-local-computer-"));
  temporaryDirectories.push(root);
  const userData = join(root, name);
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  chmodSync(userData, 0o700);
  return userData;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("local computer descriptor", () => {
  it.each(["darwin", "win32"] as const)("reports a legacy unavailable reason without making it mountable on %s", (platform) => {
    const reason = "embedded host failed: Screen Recording required; grant access in System Settings and restart OpenMausBot";
    const record = { mode: "unavailable", reason };
    expect(decodeCuaConnection(record, { platform })).toBeNull();
    expect(cuaUnavailableReason(record, platform)).toBe(reason);
    expect(cuaUnavailableReason(record, "linux")).toBeNull();
    expect(cuaUnavailableReason({ mode: "unavailable", reason: { message: reason } }, platform)).toBeNull();
    expect(cuaUnavailableReason({ mode: "unavailable", reason, mcpCommand: "/fixture/driver" }, platform)).toBeNull();
    for (const invalid of ["", " \n ", "x".repeat(2_001), null, 1]) {
      expect(cuaUnavailableReason({ mode: "unavailable", reason: invalid }, platform)).toBeNull();
    }
    expect(cuaUnavailableReason({ mode: "unavailable", reason: " padded " }, platform)).toBe("padded");
    expect(cuaUnavailableReason({ mode: "unavailable", reason: "x".repeat(2_000) }, platform)).toHaveLength(2_000);
  });

  const linuxUnavailable = {
    schemaVersion: 1, mode: "unavailable", platform: "linux", enabled: false, status: "unavailable",
    reasonCode: "linux-hyprland-plugin-required", message: "Install and enable cua-hyprland-plugin, reload Hyprland, then try again.",
    compositor: "hyprland", ownerPid: process.pid,
  };

  it.each(["unavailable", "disabled", "checking", "starting", "error", "stopped"])("preserves a Linux %s diagnostic without a mountable connection", (status) => {
    const record = { ...linuxUnavailable, status };
    expect(cuaUnavailableReason(record, "linux")).toBe("Install and enable cua-hyprland-plugin, reload Hyprland, then try again.");
    expect(decodeCuaConnection(record, { platform: "linux" })).toBeNull();
    expect(cuaUnavailableReason(record, "darwin")).toBeNull();
    expect(cuaUnavailableReason(record, "win32")).toBeNull();
    expect(cuaUnavailableReason(record, "freebsd")).toBeNull();
  });

  it("rejects malformed and unsupported Linux diagnostic records", () => {
    for (const raw of [null, [], "unavailable", {},
      ...[{ schemaVersion: undefined }, { schemaVersion: "1" }, { schemaVersion: 2 },
        { platform: "darwin" }, { mode: "linux-x11-supervised" }, { status: undefined }, { status: 1 }, { status: "ready" },
        { status: "" }, { status: " \n " }, { status: "future-status" },
        { reasonCode: undefined }, { reasonCode: 1 }, { reasonCode: " " },
        { message: undefined }, { message: {} }, { message: "" }, { message: " \n " }, { message: "x".repeat(2_001) },
      ].map((patch) => ({ ...linuxUnavailable, ...patch })),
    ]) expect(cuaUnavailableReason(raw, "linux"), JSON.stringify(raw)).toBeNull();
  });

  it("trims Linux diagnostics and keeps the existing message-length boundary", () => {
    expect(cuaUnavailableReason({ ...linuxUnavailable, message: " padded " }, "linux")).toBe("padded");
    expect(cuaUnavailableReason({ ...linuxUnavailable, message: "x".repeat(2_000) }, "linux")).toHaveLength(2_000);
  });

  it("reads only the record it is pointed at, never a guessed home folder", () => {
    expect(readCuaConnection({ platform: "darwin" })).toBeNull();
    expect(readCuaConnection({ platform: "darwin", userData: "" })).toBeNull();
  });

  it("rejects an explicitly unavailable or malformed status on an otherwise complete connection", () => {
    const userData = privateUserData("contradictory-status");
    const file = join(userData, "cua-connection.json");
    const connection = {
      mode: "embedded", socketPath: "/fixture/cua.sock", mcpCommand: "/fixture/cua-driver",
      mcpArgs: ["mcp"], mcpEnv: {},
    };
    for (const status of ["unavailable", null, {}]) {
      writeFileSync(file, JSON.stringify({ ...connection, status }), { mode: 0o600 });
      expect(readCuaConnection({ platform: "darwin", userData })).toBeNull();
      expect(readCuaConnection({ platform: "win32", userData })).toBeNull();
    }
  });

  it("accepts only the exact certified Linux X11 descriptor", () => {
    const userData = privateUserData("linux-user-data");
    const descriptor = linuxDescriptor(userData);
    writeFileSync(join(userData, "cua-connection.json"), JSON.stringify(descriptor), { mode: 0o600 });

    expect(
      readCuaConnection({
        platform: "linux",
        userData,
        validateLinuxRuntime: () => true,
      }),
    ).toEqual({
      command: descriptor.driver.path,
      args: descriptor.mcp.args,
      env: descriptor.mcp.env,
      platform: "linux",
      generation: descriptor.generation,
      scope: "local-computer",
    });
  });

  it("accepts the Omarchy descriptor, and Omarchy's package-owned driver only there and only in the bundled minor line", () => {
    const userData = privateUserData("linux-hyprland-user-data");
    const gnome = linuxDescriptor(userData, { session: "wayland" });
    const omarchy = { ...gnome, mode: "linux-wayland-hyprland-supervised", compositor: "hyprland" };
    const systemDriver = (version: string) => ({ ...omarchy, driver: { ...omarchy.driver, source: "system-package", version } });
    expect(decodeLinuxDescriptor(omarchy)).toMatchObject({ command: omarchy.driver.path, platform: "linux" });
    expect(decodeLinuxDescriptor(systemDriver("0.63.3"))).not.toBeNull();
    expect(decodeLinuxDescriptor(systemDriver("0.63.7"))).not.toBeNull();
    for (const version of ["0.63.2", "0.64.0", "1.63.3", "0.63.3-1"]) expect(decodeLinuxDescriptor(systemDriver(version)), version).toBeNull();
    expect(decodeLinuxDescriptor({ ...omarchy, driver: { ...omarchy.driver, version: "0.63.7" } })).toBeNull();
    expect(decodeLinuxDescriptor({ ...gnome, driver: { ...gnome.driver, source: "system-package" } })).toBeNull();
    expect(decodeLinuxDescriptor({ ...omarchy, compositor: "gnome-mutter" })).toBeNull();
    expect(decodeLinuxDescriptor({ ...gnome, compositor: "hyprland" })).toBeNull();
    const { CUA_DRIVER_RS_ENABLE_WAYLAND: _missing, ...withoutWayland } = omarchy.mcp.env;
    expect(decodeLinuxDescriptor({ ...omarchy, mcp: { ...omarchy.mcp, env: withoutWayland } })).toBeNull();
  });

  it("accepts the exact GNOME Wayland descriptor without weakening the X11 contract", () => {
    const userData = privateUserData("linux-wayland-user-data");
    const descriptor = linuxDescriptor(userData, { session: "wayland" });
    expect(decodeLinuxDescriptor(descriptor)).toEqual({
      command: descriptor.driver.path,
      args: descriptor.mcp.args,
      env: descriptor.mcp.env,
      platform: "linux",
      generation: descriptor.generation,
      scope: "local-computer",
    });
    expect(decodeLinuxDescriptor({ ...descriptor, compositor: "kde-kwin" })).toBeNull();
    const { CUA_DRIVER_RS_ENABLE_WAYLAND: _missing, ...x11OnlyEnv } = descriptor.mcp.env;
    expect(
      decodeLinuxDescriptor({ ...descriptor, mcp: { ...descriptor.mcp, env: x11OnlyEnv } }),
    ).toBeNull();
    const x11Descriptor = linuxDescriptor(userData);
    expect(
      decodeLinuxDescriptor({
        ...x11Descriptor,
        mcp: {
          ...x11Descriptor.mcp,
          env: { ...x11Descriptor.mcp.env, CUA_DRIVER_RS_ENABLE_WAYLAND: "1" },
        },
      }),
    ).toBeNull();
  });

  it("rejects unknown fields, stale modes, arbitrary argv, and incomplete tool surfaces", () => {
    const userData = privateUserData("linux-invalid-user-data");
    const descriptor = linuxDescriptor(userData);
    expect(decodeLinuxDescriptor({ ...descriptor, unexpected: true })).toBeNull();
    expect(decodeLinuxDescriptor({ ...descriptor, status: "starting" })).toBeNull();
    const { CUA_DRIVER_RS_TELEMETRY_ENABLED: _telemetry, ...telemetryMissing } =
      descriptor.mcp.env;
    expect(
      decodeLinuxDescriptor({
        ...descriptor,
        mcp: { ...descriptor.mcp, env: telemetryMissing },
      }),
    ).toBeNull();
    expect(
      decodeLinuxDescriptor({
        ...descriptor,
        mcp: { ...descriptor.mcp, args: ["mcp", "--socket", descriptor.daemon.socketPath, "--evil"] },
      }),
    ).toBeNull();
    expect(decodeLinuxDescriptor({ ...descriptor, toolNames: ["list_apps"] })).toBeNull();
    expect(
      decodeLinuxDescriptor({
        ...descriptor,
        mcp: {
          ...descriptor.mcp,
          env: { ...descriptor.mcp.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: "true" },
        },
      }),
    ).toBeNull();
    expect(
      decodeLinuxDescriptor({
        ...descriptor,
        driver: { ...descriptor.driver, fileIdentity: { ...descriptor.driver.fileIdentity, extra: "1" } },
      }),
    ).toBeNull();
    const { fileIdentity: _missingIdentity, ...driverWithoutIdentity } = descriptor.driver;
    expect(decodeLinuxDescriptor({ ...descriptor, driver: driverWithoutIdentity })).toBeNull();
  });

  it("fails closed when runtime ownership or liveness validation fails", () => {
    const userData = privateUserData("linux-stale-user-data");
    const descriptor = linuxDescriptor(userData);
    writeFileSync(join(userData, "cua-connection.json"), JSON.stringify(descriptor), { mode: 0o600 });
    expect(
      readCuaConnection({ platform: "linux", userData, validateLinuxRuntime: () => false }),
    ).toBeNull();
  });

  // Needs a real Linux Unix-domain socket and POSIX permission checks: the Linux lane is authoritative.
  it.skipIf(process.platform !== "linux")(
    "validates private descriptor, executable, socket, and live owned processes",
    async () => {
      const userData = privateUserData("linux-runtime-security");
      const runtimeDirectory = join(userData, "runtime");
      mkdirSync(runtimeDirectory, { mode: 0o700 });
      const descriptor = linuxDescriptor(userData);
      const file = join(userData, "cua-connection.json");
      writeFileSync(file, JSON.stringify(descriptor), { mode: 0o600 });
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(descriptor.daemon.socketPath, resolve);
      });
      try {
        chmodSync(descriptor.daemon.socketPath, 0o600);
        expect(validateLinuxDescriptorRuntime(file, descriptor)).toBe(true);
        expect(readCuaConnection({ platform: "linux", userData })).not.toBeNull();
        chmodSync(file, 0o644);
        expect(validateLinuxDescriptorRuntime(file, descriptor)).toBe(false);
        chmodSync(file, 0o600);
        expect(validateLinuxDescriptorRuntime(file, descriptor)).toBe(true);
        appendFileSync(descriptor.driver.path, "changed after descriptor publication");
        expect(validateLinuxDescriptorRuntime(file, descriptor)).toBe(false);
        expect(readCuaConnection({ platform: "linux", userData })).toBeNull();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("still rejects an old embedded-looking Linux descriptor", () => {
    const userData = privateUserData("linux-forged-user-data");
    writeFileSync(
      join(userData, "cua-connection.json"),
      JSON.stringify({
        mode: "embedded",
        mcpCommand: "/tmp/cua-driver",
        mcpArgs: ["mcp", "--embedded"],
        mcpEnv: { CUA_DRIVER_EMBEDDED: "1" },
      }),
      { mode: 0o600 },
    );
    expect(readCuaConnection({ platform: "linux", userData })).toBeNull();
  });

  it("preserves the selected Windows descriptor contract", () => {
    const userData = privateUserData("windows-user-data");
    writeFileSync(
      join(userData, "cua-connection.json"),
      JSON.stringify({
        mode: "embedded",
        socketPath: "\\\\.\\pipe\\cua-driver",
        mcpCommand: "C:\\cua-driver.exe",
        mcpArgs: ["mcp"],
        mcpEnv: { CUA_DRIVER_EMBEDDED: "1" },
      }),
    );
    expect(readCuaConnection({ platform: "win32", userData })).toEqual({
      command: "C:\\cua-driver.exe",
      args: ["mcp"],
      env: { CUA_DRIVER_EMBEDDED: "1" },
      platform: "win32",
      scope: "local-computer",
    });
  });

  it("rejects malformed legacy argv and environment values", () => {
    const userData = privateUserData("invalid-user-data");
    writeFileSync(
      join(userData, "cua-connection.json"),
      JSON.stringify({ mode: "embedded", mcpCommand: "cua-driver", mcpArgs: "mcp" }),
    );
    expect(readCuaConnection({ platform: "win32", userData })).toBeNull();
    writeFileSync(join(userData, "cua-connection.json"), JSON.stringify({ mode: "unknown", mcpCommand: "cua-driver", mcpArgs: ["mcp"] }));
    expect(readCuaConnection({ platform: "win32", userData })).toBeNull();
  });
});
