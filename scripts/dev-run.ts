// `pnpm dev`, `pnpm dev:server` and `pnpm dev:desktop`: each runs in the development profile (scripts/dev-profile.ts).
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertIsolated, DevProfileError, devConfig, devEnvironment, displayVariables, installedAppFolders, resolveDevProfile, ROOT } from "./dev-profile.ts";

const TARGETS = ["server", "ui", "desktop"] as const;
type Target = (typeof TARGETS)[number];

function command(target: Target, userData: string): { file: string; args: string[] } {
  if (target === "server") return { file: process.execPath, args: ["--experimental-strip-types", join(ROOT, "server", "dev-server.ts")] };
  if (target === "ui") return { file: process.execPath, args: [join(ROOT, "node_modules", "vite", "bin", "vite.js"), "--strictPort"] };
  const electron = createRequire(import.meta.url)("electron") as string;
  return { file: electron, args: [ROOT, `--user-data-dir=${userData}`] };
}

/** Electron on Linux exits at startup without a connection to the display; nothing else of the parent's environment follows. */
function displayVariables(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return {};
  const names = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
  return Object.fromEntries(names.filter((name) => parent[name]).map((name) => [name, parent[name]]));
}

function main(): number | null {
  const target = process.argv[2] as Target | undefined;
  if (!target || !TARGETS.includes(target)) throw new DevProfileError(`usage: dev-run.ts ${TARGETS.join("|")}`);
  const profile = resolveDevProfile(process.env);
  assertIsolated(profile, installedAppFolders());

  const env = devEnvironment(profile, process.env);
  for (const folder of [profile.userData, env.TEMP, env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME]) {
    if (folder) mkdirSync(folder, { recursive: true });
  }
  const config = join(profile.dataDir, "config.json");
  if (!existsSync(config)) writeFileSync(config, JSON.stringify(devConfig(), null, 2));

  console.log(`[dev:${target}] profile ${profile.dir}`);
  console.log(`[dev:${target}] server :${profile.serverPort}  ui :${profile.uiPort}  engine: fake only`);

  if (target === "desktop") {
    const staged = spawnSync(process.execPath, [join(ROOT, "scripts", "prepare-cloudflared.mjs"), "--current"], { cwd: ROOT, env: process.env, stdio: "inherit" });
    if (staged.status !== 0) return staged.status ?? 1;
  }
  const { file, args } = command(target, profile.userData);
  const child = spawn(file, args, { cwd: ROOT, env: target === "desktop" ? { ...env, ...displayVariables(process.env) } : env, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  child.on("exit", (code) => process.exit(code ?? 1));
  return null;
}

try {
  const code = main();
  if (code !== null) process.exit(code);
} catch (error) {
  if (!(error instanceof DevProfileError)) throw error;
  console.error(`dev profile refused: ${error.message}`);
  process.exit(2);
}
