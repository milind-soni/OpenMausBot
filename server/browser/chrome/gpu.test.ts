import { describe, expect, it } from "vitest";

import { detectLinuxGpuDevices, resolveChromeGpu, type LinuxGpuDevices } from "./gpu.ts";

const NONE: LinuxGpuDevices = { driPresent: false, driAccessible: false, nvidiaPresent: false, nvidiaAccessible: false };
const DRI_OK: LinuxGpuDevices = { driPresent: true, driAccessible: true, nvidiaPresent: false, nvidiaAccessible: false };
const DRI_DENIED: LinuxGpuDevices = { driPresent: true, driAccessible: false, nvidiaPresent: false, nvidiaAccessible: false };
const NVIDIA_OK: LinuxGpuDevices = { driPresent: false, driAccessible: false, nvidiaPresent: true, nvidiaAccessible: true };
const NVIDIA_DENIED: LinuxGpuDevices = { driPresent: false, driAccessible: false, nvidiaPresent: true, nvidiaAccessible: false };

describe("detectLinuxGpuDevices", () => {
  it("detects accessible /dev/dri render and card nodes", () => {
    const exists = (path: string) => path === "/dev/dri";
    const readdir = () => ["by-path", "card0", "renderD128"];
    const accessible = (path: string) => path.endsWith("renderD128");
    expect(detectLinuxGpuDevices(exists, readdir, accessible)).toEqual(DRI_OK);
  });

  it("distinguishes present but inaccessible /dev/dri nodes", () => {
    const exists = (path: string) => path === "/dev/dri";
    const readdir = () => ["renderD128"];
    expect(detectLinuxGpuDevices(exists, readdir, () => false)).toEqual(DRI_DENIED);
  });

  it("detects per-GPU /dev/nvidia<N> nodes and ignores control-only /dev/nvidiactl", () => {
    const exists = (path: string) => path === "/dev";
    const readdir = (dir: string) => (dir === "/dev" ? ["null", "nvidiactl", "nvidia-uvm", "nvidia0"] : []);
    expect(detectLinuxGpuDevices(exists, readdir, (path) => path.endsWith("nvidia0"))).toEqual(NVIDIA_OK);
    // Accessible /dev/nvidiactl alone does not grant access to a per-GPU node.
    expect(detectLinuxGpuDevices(exists, readdir, (path) => path.endsWith("nvidiactl"))).toEqual(NVIDIA_DENIED);
    // Hosts whose GPU numbering starts above zero still work.
    const gpuOne = (dir: string) => (dir === "/dev" ? ["nvidiactl", "nvidia1"] : []);
    expect(detectLinuxGpuDevices(exists, gpuOne, (path) => path.endsWith("nvidia1"))).toEqual(NVIDIA_OK);
    // Control node without any /dev/nvidia<N> node reports no usable NVIDIA GPU.
    const ctlOnly = (dir: string) => (dir === "/dev" ? ["nvidiactl", "nvidia-modeset"] : []);
    expect(detectLinuxGpuDevices(exists, ctlOnly, () => true)).toEqual(NONE);
  });

  it("returns all false when no GPU devices exist", () => {
    expect(detectLinuxGpuDevices(() => false, () => [], () => false)).toEqual(NONE);
  });
});

describe("resolveChromeGpu", () => {
  it("stays off when disabled or off Linux", () => {
    expect(resolveChromeGpu("off", "linux", () => DRI_OK)).toEqual({ backend: null, warning: null });
    expect(resolveChromeGpu("auto", "darwin", () => DRI_OK)).toEqual({ backend: null, warning: null });
    expect(resolveChromeGpu("vulkan", "win32", () => NVIDIA_OK)).toEqual({ backend: null, warning: null });
  });

  it("picks ANGLE EGL for auto, desktop GL for explicit gl, and Vulkan for vulkan when an accessible GPU is present", () => {
    expect(resolveChromeGpu("auto", "linux", () => DRI_OK)).toEqual({ backend: "gl-egl", warning: null });
    expect(resolveChromeGpu("auto", "linux", () => NVIDIA_OK)).toEqual({ backend: "gl-egl", warning: null });
    expect(resolveChromeGpu("gl", "linux", () => NVIDIA_OK)).toEqual({ backend: "gl", warning: null });
    expect(resolveChromeGpu("vulkan", "linux", () => DRI_OK)).toEqual({ backend: "vulkan", warning: null });
  });

  it("falls back cleanly with a permission warning when GPU nodes exist but cannot be opened", () => {
    const dri = resolveChromeGpu("auto", "linux", () => DRI_DENIED);
    expect(dri.backend).toBeNull();
    expect(dri.warning).toContain("/dev/dri");
    expect(dri.warning).toContain("video/render");

    const nvidia = resolveChromeGpu("vulkan", "linux", () => NVIDIA_DENIED);
    expect(nvidia.backend).toBeNull();
    expect(nvidia.warning).toContain("/dev/nvidia*");
  });

  it("falls back cleanly with a missing-device warning when no GPU is mounted", () => {
    const result = resolveChromeGpu("auto", "linux", () => NONE);
    expect(result.backend).toBeNull();
    expect(result.warning).toContain("no /dev/dri or /dev/nvidia* device");
  });
});
