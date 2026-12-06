// The system ssh client, as the server install and its tunnels use it: the person's own ~/.ssh/config, keys and agent
// decide how to connect. This app never reads a key file.
import { spawn as nodeSpawn, execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join, resolve } from "node:path";
import { offeredHost, parseSshG, sshConfigHosts, sshConfigIncludes } from "./server-install-plan.mjs";

/** ssh keeps the first value it reads, so the person's own config goes first; `-F` skips the system file, so it goes
 * last. The same order as the bots' VPS connections. */
export function sshConfigText(home, systemConfig = "/etc/ssh/ssh_config", exists = existsSync) {
  const user = join(home, ".ssh", "config");
  return [
    "# Written by the MausBot app for the servers it sets up. Regenerated; your own ~/.ssh/config wins.",
    ...(exists(user) ? [`Include ${JSON.stringify(user)}`] : []),
    ...(exists(systemConfig) ? [`Include ${JSON.stringify(systemConfig)}`] : []),
    "",
  ].join("\n");
}

/** macOS caps a Unix socket path at 104 bytes, so the shared connection's socket lives in a short private folder. */
function controlDirectory(platform) {
  if (platform === "win32") return null;
  const uid = process.getuid?.() ?? 0;
  const dir = `/tmp/omb-sshi-${uid}-${createHash("sha256").update(resolve(osHomedir())).digest("hex").slice(0, 8)}`;
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") return null; }
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid) return null;
    chmodSync(dir, 0o700);
    return dir;
  } catch { return null; }
}

/**
 * `dir`: this app's own folder for the generated config. `home`: whose ~/.ssh/config to use. Windows OpenSSH has no
 * shared connections, so there each command connects on its own.
 */
export function createSshClient({ dir, home = osHomedir(), platform = process.platform, spawn = nodeSpawn, execFile = nodeExecFile, env = process.env } = {}) {
  let configPath = null;
  const config = () => {
    if (configPath) return configPath;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "config");
    const text = sshConfigText(home);
    let same = false;
    try { same = readFileSync(path, "utf8") === text; } catch {}
    if (!same) { writeFileSync(`${path}.tmp`, text, { mode: 0o600 }); renameSync(`${path}.tmp`, path); }
    configPath = path;
    return path;
  };
  const control = controlDirectory(platform);

  /** Options every connection shares: no prompts (the app has no terminal to ask in), a new host's key accepted once
   * and a changed one refused, and a dead link noticed within a minute. */
  const base = ({ sshPort, share }) => [
    "-F", config(),
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    ...(share && control ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${control}/%C`, "-o", "ControlPersist=120"] : ["-o", "ControlMaster=no", "-o", "ControlPath=none"]),
    ...(sshPort ? ["-p", String(sshPort)] : []),
  ];

  /** Runs `script` with `sh -s` there; `onLine` gets each line it prints. Resolves with the exit code and the end of
   * what ssh said on stderr. */
  function run(target, script, { sshPort, onLine, signal } = {}) {
    return new Promise((done) => {
      const child = spawn("ssh", [...base({ sshPort, share: true }), "-T", "--", target, "sh -s"], { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
      let stderr = "", rest = "";
      const abort = () => child.kill("SIGTERM");
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        rest += chunk;
        const lines = rest.split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) onLine?.(line.replace(/\r$/, ""));
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
      child.stdin.on("error", () => {});
      child.once("error", (error) => done({ code: 255, stderr: error.message }));
      child.once("close", (code) => {
        signal?.removeEventListener("abort", abort);
        if (rest) onLine?.(rest);
        done({ code: code ?? 255, stderr });
      });
      child.stdin.end(script);
    });
  }

  /** A long-lived `ssh -N -L`: 127.0.0.1:local here reaches 127.0.0.1:remote there. Its own connection, never shared,
   * so stopping an install's connection never drops it. */
  function forward(target, { local, remote, sshPort }) {
    return spawn("ssh", [...base({ sshPort, share: false }), "-N", "-T", "-o", "ExitOnForwardFailure=yes", "-L", `127.0.0.1:${local}:127.0.0.1:${remote}`, "--", target], { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
  }

  /** The Host names in the person's ssh config (and the files it includes), each with where it goes. */
  async function hosts() {
    const names = [];
    const seen = new Set();
    const read = (path, depth) => {
      if (depth > 3 || seen.has(path)) return;
      seen.add(path);
      let text;
      try { text = readFileSync(path, "utf8"); } catch { return; }
      for (const name of sshConfigHosts(text)) if (!names.includes(name)) names.push(name);
      for (const include of sshConfigIncludes(text, join(home, ".ssh"))) for (const file of expand(include, home)) read(file, depth + 1);
    };
    read(join(home, ".ssh", "config"), 0);
    const resolved = await Promise.all(names.slice(0, 40).map((name) => new Promise((done) => {
      execFile("ssh", ["-F", config(), "-G", "--", name], { timeout: 4000, env, windowsHide: true }, (error, stdout) => done({ name, ...(error ? { hostname: null, user: null, port: 22 } : parseSshG(stdout)) }));
    })));
    return resolved.filter(offeredHost);
  }

  return { run, forward, hosts, base };
}

/** `~/` and a trailing `*` in an Include path; anything fancier is skipped. */
function expand(pattern, home) {
  const path = pattern.startsWith("~/") ? join(home, pattern.slice(2)) : pattern;
  if (!path.includes("*")) return [path];
  const at = path.lastIndexOf("/");
  const folder = path.slice(0, at);
  const match = new RegExp(`^${path.slice(at + 1).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  try {
    return readdirSync(folder).filter((name) => match.test(name)).sort().map((name) => join(folder, name));
  } catch { return []; }
}
