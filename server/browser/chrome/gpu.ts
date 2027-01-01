// Hardware GPU detection and backend resolution for OpenMausBot's own Chrome engine on Linux.
// Off by default so existing stealth and container defaults stay unchanged until an operator opts in via
// browserEngine.gpu or OMB_BROWSER_GPU.
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { BrowserGpuMode } from "../config.ts";

export type ChromeGpuBackend = "gl" | "gl-egl" | "vulkan";

export interface LinuxGpuDevices {
  /** A render or card node exists under /dev/dri. */
  driPresent: boolean;
  /** This process can open at least one /dev/dri render or card node for read/write. */
  driAccessible: boolean;
  /** A per-GPU NVIDIA device node (/dev/nvidia<N>) exists. */
  nvidiaPresent: boolean;
  /** This process can open at least one per-GPU NVIDIA device node (/dev/nvidia<N>) for read/write. */
  nvidiaAccessible: boolean;
}

export interface ResolvedChromeGpu {
  backend: ChromeGpuBackend | null;
  warning: string | null;
}

const DRI_NODE = /^(?:renderD\d+|card\d+)$/;
const NVIDIA_GPU_NODE = /^nvidia\d+$/;

function canReadWrite(path: string): boolean {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectLinuxGpuDevices(
  exists: (path: string) => boolean = existsSync,
  readdir: (path: string) => string[] = (dir) => readdirSync(dir),
  accessible: (path: string) => boolean = canReadWrite,
): LinuxGpuDevices {
  let driPresent = false;
  let driAccessible = false;
  if (exists("/dev/dri")) {
    try {
      const nodes = readdir("/dev/dri").filter((name) => DRI_NODE.test(name));
      driPresent = nodes.length > 0;
      driAccessible = nodes.some((name) => accessible(join("/dev/dri", name)));
    } catch {
      driPresent = false;
      driAccessible = false;
    }
  }
  let nvidiaPresent = false;
  let nvidiaAccessible = false;
  if (exists("/dev")) {
    try {
      const nodes = readdir("/dev").filter((name) => NVIDIA_GPU_NODE.test(name));
      nvidiaPresent = nodes.length > 0;
      nvidiaAccessible = nodes.some((name) => accessible(join("/dev", name)));
    } catch {
      nvidiaPresent = false;
      nvidiaAccessible = false;
    }
  }
  return { driPresent, driAccessible, nvidiaPresent, nvidiaAccessible };
}

/** Resolves an operator's GPU preference into a Chrome ANGLE backend on Linux, or falls back cleanly when no accessible
 * GPU device is present in the container or host. */
export function resolveChromeGpu(
  mode: BrowserGpuMode,
  platform: NodeJS.Platform = process.platform,
  detect: () => LinuxGpuDevices = detectLinuxGpuDevices,
): ResolvedChromeGpu {
  if (mode === "off" || platform !== "linux") return { backend: null, warning: null };
  const devices = detect();
  if (devices.driAccessible || devices.nvidiaAccessible) {
    const backend: ChromeGpuBackend = mode === "vulkan" ? "vulkan" : mode === "gl" ? "gl" : "gl-egl";
    return { backend, warning: null };
  }
  if (devices.driPresent || devices.nvidiaPresent) {
    const found = [devices.driPresent ? "/dev/dri" : null, devices.nvidiaPresent ? "/dev/nvidia*" : null].filter(Boolean).join(" / ");
    return {
      backend: null,
      warning: `browser gpu: found ${found}, but this user cannot read/write the GPU device; add the host video/render group or check permissions. Falling back to default rendering.`,
    };
  }
  return {
    backend: null,
    warning: "browser gpu: GPU acceleration was requested, but no /dev/dri or /dev/nvidia* device is available in this environment; falling back to default rendering.",
  };
}
