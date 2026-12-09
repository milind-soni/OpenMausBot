#!/usr/bin/env node
// Local developer environment doctor: checks Node, native addons, local port availability,
// and Tailscale / multi-tailnet / HTTPS serve readiness without launching any macOS GUI apps.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { promisify } from "node:util";

import { DEFAULT_HTTPS_SERVE_PORTS, pickAvailableServePort, servePortTaken, tailscaleEnvironment } from "../electron/tailnet.mjs";
import { checkTailscale, listTailscalePeers, listTailscaleProfiles, tailscaleInstall } from "../electron/tailscale-check.mjs";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const jsonMode = process.argv.includes("--json");

function probePort(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", (error) => resolve({ free: false, code: error?.code ?? "EADDRINUSE" }));
    server.listen(port, host, () => server.close(() => resolve({ free: true })));
  });
}

async function checkBinary(cmd, args = ["--version"]) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 3000 });
    return { ok: true, version: stdout.trim().split(/\r?\n/)[0] ?? "" };
  } catch (error) {
    return { ok: false, error: error?.code ?? error?.message ?? "not found" };
  }
}

function checkModule(name) {
  try {
    require.resolve(name);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.code ?? error?.message ?? "missing" };
  }
}

async function checkServePorts(cli) {
  if (!cli) return null;
  try {
    const { stdout } = await execFileAsync(cli, ["serve", "status", "--json"], {
      timeout: 3000,
      env: tailscaleEnvironment(),
    });
    const busy = DEFAULT_HTTPS_SERVE_PORTS.filter((port) => servePortTaken(stdout, port));
    const available = pickAvailableServePort(stdout, DEFAULT_HTTPS_SERVE_PORTS);
    return { checked: true, busy, nextAvailable: available };
  } catch {
    return { checked: false, busy: [], nextAvailable: null };
  }
}

async function main() {
  const checks = [];
  const add = (name, level, detail, hint = null) => checks.push({ name, level, detail, ...(hint ? { hint } : {}) });

  const major = Number(process.versions.node.split(".")[0]);
  add(
    "node",
    major >= 24 ? "ok" : "error",
    `v${process.versions.node}`,
    major >= 24 ? null : "OpenMausBot requires Node >= 24 (see package.json engines).",
  );

  const pnpm = await checkBinary("pnpm", ["--version"]);
  add("pnpm", pnpm.ok ? "ok" : "error", pnpm.ok ? pnpm.version : String(pnpm.error), pnpm.ok ? null : "Install pnpm@10 (corepack enable).");

  for (const pkg of ["electron", "@duckdb/node-api", "@resvg/resvg-js", "esbuild"]) {
    const mod = checkModule(pkg);
    add(pkg, mod.ok ? "ok" : "warn", mod.ok ? "installed" : "missing", mod.ok ? null : "Run `pnpm install` to restore dependencies.");
  }

  const ombPort = Number(process.env.OMB_PORT) || 8799;
  const portProbe = await probePort(ombPort);
  add(
    `port:${ombPort}`,
    portProbe.free ? "ok" : "warn",
    portProbe.free ? "free on 127.0.0.1" : `in use (${portProbe.code})`,
    portProbe.free ? null : "Another OpenMausBot server may already be running; set OMB_PORT to run a second instance.",
  );

  const install = tailscaleInstall();
  if (install === "none") {
    add("tailscale", "info", "not installed", "Optional: install Tailscale CLI for remote access and multi-device tailnet discovery.");
  } else if (install === "app-only") {
    add(
      "tailscale",
      "warn",
      "macOS App Store / standalone app only (no standalone CLI)",
      "Desktop stays safe without launching Tailscale.app; install the Homebrew CLI (`brew install tailscale`) for headless/multi-tailnet tooling.",
    );
  } else {
    const status = await checkTailscale({ install: () => install });
    if (status.state === "ready") {
      const [network, profiles, serve] = await Promise.all([
        listTailscalePeers({ install: () => install }),
        listTailscaleProfiles({ install: () => install }),
        checkServePorts(status.cli),
      ]);
      const onlinePeers = network.peers.filter((peer) => peer.online).length;
      const tailnet = network.tailnet?.magicDnsSuffix ?? "unknown tailnet";
      add(
        "tailscale",
        "ok",
        `${status.name} (${tailnet}, https=${status.https ? "on" : "off"}, peers=${onlinePeers}/${network.peers.length} online)`,
      );
      if (profiles.length > 1) {
        const active = profiles.find((profile) => profile.active);
        add(
          "tailscale:profiles",
          "warn",
          `${profiles.length} profiles detected (active: ${active ? `${active.tailnet} / ${active.account}` : "unknown"})`,
          "Saved servers on another tailnet will appear unreachable until you `tailscale switch` back to that profile.",
        );
      }
      if (serve?.checked) {
        add(
          "tailscale:serve",
          serve.busy.includes(443) ? "warn" : "ok",
          serve.busy.length
            ? `busy ports: ${serve.busy.join(", ")}; next available HTTPS port: ${serve.nextAvailable ?? "none"}`
            : `ports ${DEFAULT_HTTPS_SERVE_PORTS.join(", ")} available`,
          serve.busy.includes(443) && serve.nextAvailable
            ? `Port 443 is busy; OpenMausBot can fall back to HTTPS port ${serve.nextAvailable}.`
            : null,
        );
      }
    } else {
      add("tailscale", "warn", `state=${status.state}`, "Run `tailscale status` or sign in to use Tailscale remote access.");
    }
  }

  const hasError = checks.some((check) => check.level === "error");
  if (jsonMode) {
    console.log(JSON.stringify({ ok: !hasError, checks }, null, 2));
  } else {
    const icon = { ok: "[OK]  ", warn: "[WARN]", info: "[INFO]", error: "[FAIL]" };
    console.log("OpenMausBot Developer Doctor\n");
    for (const check of checks) {
      console.log(`${icon[check.level]} ${check.name.padEnd(20)} ${check.detail}`);
      if (check.hint) console.log(`       -> ${check.hint}`);
    }
  }
  process.exit(hasError ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
