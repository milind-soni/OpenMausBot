import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { configureLinuxGraphics, linuxDisablesGpu, SOFTWARE_RENDERING_ARG } from "./linux-gpu.mjs";

const only = (...paths) => (p) => paths.includes(p);

test("NVIDIA keeps software rendering", () => {
  assert.equal(linuxDisablesGpu({ env: {}, exists: only("/proc/driver/nvidia/version") }), true);
  assert.equal(linuxDisablesGpu({ env: {}, exists: only("/sys/module/nvidia") }), true);
});

test("Intel, AMD and other drivers use the GPU", () => {
  assert.equal(linuxDisablesGpu({ env: {}, exists: only() }), false);
});

test("OMB_LINUX_GPU overrides detection either way", () => {
  assert.equal(linuxDisablesGpu({ env: { OMB_LINUX_GPU: "off" }, exists: only() }), true);
  assert.equal(linuxDisablesGpu({ env: { OMB_LINUX_GPU: "on" }, exists: only("/sys/module/nvidia") }), false);
});

test("the main window tells its page when it renders without a GPU, so pop-ups drop their blur", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const preload = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  assert.match(main, /linuxSoftwareRendering \? \[SOFTWARE_RENDERING_ARG\] : \[\]/);
  assert.equal(SOFTWARE_RENDERING_ARG, "--omb-software-rendering=1");
  assert.match(preload, /softwareRendering: process\.argv\.includes\("--omb-software-rendering=1"\)/);
  assert.match(main, /linuxDisablesGpu\(\) \|\| app\.commandLine\.hasSwitch\("disable-gpu"\)/);
  // My Cloud's page is remote: it needs the flag too.
  assert.match(preload, /const REMOTE_SAFE = new Set\(\[[^\]]*"softwareRendering"/);
});

test("the Wayland color manager is disabled and an existing disable-features list is kept", () => {
  const run = (existing) => {
    const switches = new Map();
    configureLinuxGraphics({ getSwitchValue: key => key === "disable-features" ? existing : "", appendSwitch: (name, value) => switches.set(name, value) }, { env: {} });
    return switches.get("disable-features");
  };
  assert.equal(run(""), "WaylandWpColorManagerV1");
  assert.equal(run("Foo,Bar"), "Foo,Bar,WaylandWpColorManagerV1");
});

test("keeps Intel hardware acceleration but excludes Vulkan on native Wayland", () => {
  const run = (platform, env, vendor = "0x8086", primary = "1") => {
    const switches = new Map([["ozone-platform", platform], ["disable-features", "KeepMe"]]);
    configureLinuxGraphics({
      getSwitchValue: name => switches.get(name),
      appendSwitch: (name, value) => switches.set(name, value),
    }, {
      env, exists: only("/sys/bus/pci/devices/0000:00:02.0"),
      readFile: path => {
        if (!vendor) throw new Error("not readable");
        return path.endsWith("/vendor") ? vendor : primary;
      },
    });
    return switches.get("disable-features");
  };
  const wayland = { WAYLAND_DISPLAY: "wayland-0" };
  const standard = "KeepMe,WaylandWpColorManagerV1";
  assert.equal(linuxDisablesGpu({ env: wayland, exists: only() }), false);
  assert.equal(run("wayland", {}), standard + ",Vulkan");
  assert.equal(run("auto", wayland), standard + ",Vulkan");
  assert.equal(run("", { XDG_SESSION_TYPE: "wayland" }), standard + ",Vulkan");
  assert.equal(run("", { ELECTRON_OZONE_PLATFORM_HINT: "wayland" }), standard + ",Vulkan");
  assert.equal(run("x11", wayland), standard);
  assert.equal(run("", { XDG_SESSION_TYPE: "x11" }), standard);
  assert.equal(run("", { ...wayland, OMB_LINUX_GPU: "on" }), standard);
  assert.equal(run("", wayland, "0x1002"), standard);
  assert.equal(run("", wayland, "0x8086", "0"), standard);
  assert.equal(run("", wayland, ""), standard);
});
