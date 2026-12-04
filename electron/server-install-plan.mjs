// What the desktop runs on a machine of the person's own to install MausBot's server there over ssh: the host list from
// ~/.ssh/config, the checks, the install, start, uninstall scripts, and how to read what they print. Pure: no processes.
//
// Security invariant: the remote login shell only ever sees the constant command `sh -s`. Each script goes over stdin,
// and every value in it is validated here and single-quoted.
import { createHash } from "node:crypto";

/** Node.js the server runs on, kept in the install folder so a system upgrade never stops it. */
export const NODE_PIN = {
  version: "24.22.0",
  sha256: {
    "darwin-arm64": "6a9724d9b50a5f22b4816cded441b5a8d9ddae546191a5e5b7efa5a5e2ee26d5",
    "darwin-x64": "495e3f273c645f3c4677d438304cdfc701729ea5dec5728f5c8e76a2dece4b91",
    "linux-arm64": "b7e7991d5407815adfa74a2a9cd4db683552c8ce32ff4a295c22e972849c3f5d",
    "linux-x64": "28ea0a438de9a13bd7891fd758eee6c7819ee8af5442dfd8d45bd65e56d4228c",
  },
};

export const DEFAULT_INSTALL_FOLDER = ".openmausbot-server";
export const DEFAULT_REMOTE_PORT = 8799;
export const SYSTEMD_USER_UNIT = "openmausbot-server.service";
export const LAUNCHD_SERVER_LABEL = "com.openmausbot.server";
/** Free space the install needs: Node.js, the server package and room for its data to start. */
export const MIN_FREE_MB = 1024;

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;
const IPV6 = /^[0-9A-Fa-f:]{2,39}$/;
const FOLDER = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** Where people keep git remotes, not machines to install on. */
const CODE_HOSTS = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com|source\.developers\.google\.com)$/i;

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** A Host name from ~/.ssh/config, or `user@host` typed in: never anything ssh could read as an option. */
export function sshTarget(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) return { ok: false, problem: "empty" };
  const at = text.lastIndexOf("@");
  const user = at === -1 ? null : text.slice(0, at);
  const host = at === -1 ? text : text.slice(at + 1);
  if (user !== null && !USER.test(user)) return { ok: false, problem: "user" };
  if (!ALIAS.test(host) && !(host.includes(":") && IPV6.test(host))) return { ok: false, problem: "host" };
  return { ok: true, target: user ? `${user}@${host}` : host, host };
}

export function validFolder(folder) {
  return typeof folder === "string" && FOLDER.test(folder) && !folder.split("/").some((part) => part === "." || part === "..");
}

export function validVersion(version) {
  return typeof version === "string" && VERSION.test(version);
}

/** Semver order of two versions, `-1`, `0` or `1`; null when either isn't one. A pre-release comes before its release. */
export function compareVersions(a, b) {
  const parse = (text) => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(typeof text === "string" ? text.trim() : "");
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) < Number(y[i]) ? -1 : 1;
  if (!x[4] || !y[4]) return x[4] === y[4] ? 0 : x[4] ? -1 : 1;
  const left = x[4].split("."), right = y[4].split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined || right[i] === undefined) return left[i] === undefined ? -1 : 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]), rn = /^\d+$/.test(right[i]);
    if (ln && rn) return Number(left[i]) < Number(right[i]) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** One install on one machine, whatever name reached it: a hash of the machine's id and ssh host key (either will do),
 * its host name and the remote user. Null when the checks learned neither id nor key. The folder is compared beside it.
 * The host name keeps apart machines cloned from one image that kept its id and host keys. */
export function machineKey(facts) {
  const id = /^[0-9A-Fa-f-]{16,64}$/.test(facts?.machine_id ?? "") ? facts.machine_id.toLowerCase() : "";
  const hostKey = /^[A-Za-z0-9+/=]{16,1024}$/.test(facts?.host_key ?? "") ? facts.host_key : "";
  const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(facts?.hostname ?? "") ? facts.hostname.toLowerCase() : "";
  const user = USER.test(facts?.user ?? "") ? facts.user : "";
  if ((!id && !hostKey) || !user) return null;
  return createHash("sha256").update(`${id}\n${hostKey}\n${name}\n${user}`).digest("hex").slice(0, 32);
}

export function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65000;
}

/** The Host names in an ssh_config's text, without patterns (`*`, `?`, `!`), in order, once each. `Include` is left to
 * the caller, which passes the included files' text in. */
export function sshConfigHosts(text) {
  const names = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const match = /^host\s*[=\s]\s*(.+)$/i.exec(line);
    if (!match) continue;
    for (const name of match[1].split(/\s+/)) {
      const bare = name.replace(/^"|"$/g, "");
      if (!/[*?!]/.test(bare) && ALIAS.test(bare) && !names.includes(bare)) names.push(bare);
    }
  }
  return names;
}

/** `Include` lines of an ssh_config, as ssh reads them: relative paths are under ~/.ssh. */
export function sshConfigIncludes(text, sshDir) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const match = /^\s*include\s*[=\s]\s*(.+)$/i.exec(raw.replace(/#.*/, ""));
    if (!match) continue;
    for (const part of match[1].trim().split(/\s+/)) {
      const path = part.replace(/^"|"$/g, "");
      out.push(path.startsWith("/") || path.startsWith("~") ? path : `${sshDir}/${path}`);
    }
  }
  return out;
}

/** `ssh -G <name>`: where a Host name really goes. */
export function parseSshG(text) {
  const read = (key) => new RegExp(`^${key} (.+)$`, "mi").exec(String(text))?.[1]?.trim() ?? null;
  const port = Number(read("port"));
  return { hostname: read("hostname"), user: read("user"), port: Number.isInteger(port) && port > 0 ? port : 22 };
}

/** A Host name worth offering: not a git host. */
export function offeredHost(resolved) {
  return !(resolved.hostname && CODE_HOSTS.test(resolved.hostname));
}

const SCRIPT_HEAD = [
  "set -u",
  "umask 077",
  "say() { printf '@@%s\\n' \"$*\"; }",
  "fact() { printf '@@fact %s=%s\\n' \"$1\" \"$2\"; }",
  "fail() { printf '@@fail %s %s\\n' \"$1\" \"$(printf '%s' \"${2:-}\" | tr '\\n' ' ' | cut -c1-600)\"; exit 1; }",
  "have() { command -v \"$1\" >/dev/null 2>&1; }",
  // A download that stalls (under 50 KB/s for 30 s) or runs past 15 minutes stops and is tried again, up to 3 more times.
  "get() { if have curl; then curl -fsSL --connect-timeout 20 --speed-limit 51200 --speed-time 30 --max-time 900 --retry 3 --retry-delay 3 -o \"$2\" \"$1\"; elif have wget; then wget -q -T 30 -t 4 -O \"$2\" \"$1\"; else return 1; fi; }",
  "health() { if have curl; then curl -fsS -m 3 \"http://127.0.0.1:$1/api/health\" 2>/dev/null; elif have wget; then wget -q -T 3 -O - \"http://127.0.0.1:$1/api/health\" 2>/dev/null; fi; }",
];

function rootLine(folder) {
  if (!validFolder(folder)) throw new Error("install folder");
  return `ROOT="$HOME"/${shellQuote(folder)}`;
}

/** `olds [keep]`: the versions in `$ROOT/app` that neither `current` nor `previous` points at (nor `keep`), one path a
 * line, with any half-finished install. Only names shaped like a version are ever listed. `prune [keep]` removes them
 * and the npm cache the install used. */
const PRUNE_FUNCTIONS = [
  "olds() {",
  "  CUR=$(readlink \"$ROOT/current\" 2>/dev/null); PREV=$(readlink \"$ROOT/previous\" 2>/dev/null)",
  "  for d in \"$ROOT\"/app/*; do",
  "    [ -d \"$d\" ] || continue; n=${d##*/}; b=${n%.partial}",
  "    case \"$b\" in ''|*[!0-9.]*) continue;; esac",
  "    case \"$n\" in \"${1:-}\"|\"${1:-}.partial\") continue;; esac",
  "    [ \"app/$n\" = \"$CUR\" ] || [ \"app/$n\" = \"$PREV\" ] || [ \"$d\" = \"$CUR\" ] || [ \"$d\" = \"$PREV\" ] || printf '%s\\n' \"$d\"",
  "  done",
  "}",
  "prune() { olds \"${1:-}\" | while IFS= read -r d; do rm -rf \"$d\"; done; rm -rf \"$ROOT/npm-cache\"; }",
];

/** Reads the machine without changing it, beyond making the install folder and a test file there it removes at once.
 * Prints one `@@fact key=value` per line. */
export function preflightScript({ folder = DEFAULT_INSTALL_FOLDER, port = DEFAULT_REMOTE_PORT } = {}) {
  if (!validPort(port)) throw new Error("port");
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    `PORT=${port}`,
    "fact os \"$(uname -s 2>/dev/null)\"",
    "fact arch \"$(uname -m 2>/dev/null)\"",
    "fact home \"$HOME\"",
    "fact user \"$(id -un 2>/dev/null)\"",
    "fact uid \"$(id -u 2>/dev/null)\"",
    "if ls /lib/ld-musl-* >/dev/null 2>&1; then fact libc musl; else fact libc glibc; fi",
    "mkdir -p \"$ROOT\" 2>/dev/null; fact disk_mb \"$(df -Pk \"$ROOT\" 2>/dev/null | awk 'NR==2 {print int($4/1024)}')\"",
    // Old versions and a leftover npm cache the install removes count as free: a disk filled by them isn't refused.
    ...PRUNE_FUNCTIONS,
    "fact reclaim_mb \"$({ olds; [ -d \"$ROOT/npm-cache\" ] && printf '%s\\n' \"$ROOT/npm-cache\"; } | while IFS= read -r d; do du -sk \"$d\" 2>/dev/null; done | awk '{s += $1} END {print int(s/1024)}')\"",
    // A home mounted noexec takes the files and then can't run Node.js from them.
    "X=\"$ROOT/.exec-check\"",
    "if printf '#!/bin/sh\\necho ok\\n' >\"$X\" 2>/dev/null && chmod 700 \"$X\" 2>/dev/null; then if [ \"$(\"$X\" 2>/dev/null)\" = ok ]; then fact exec yes; else fact exec no; fi; else fact exec unknown; fi; rm -f \"$X\"",
    // Which machine this is, whatever name reached it: one install there is one entry here.
    "M=$(cat /etc/machine-id 2>/dev/null); [ -n \"$M\" ] || M=$(cat /var/lib/dbus/machine-id 2>/dev/null)",
    `[ -n "$M" ] || M=$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | awk -F'"' '/IOPlatformUUID/ {print $4}')`,
    "fact machine_id \"$M\"",
    "fact hostname \"$(uname -n 2>/dev/null)\"",
    "for K in /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub /etc/ssh/ssh_host_rsa_key.pub; do if [ -r \"$K\" ]; then fact host_key \"$(cut -d' ' -f2 \"$K\")\"; break; fi; done",
    "if have node; then fact node \"$(node --version 2>/dev/null)\"; else fact node none; fi",
    "if have docker; then fact docker yes; else fact docker no; fi",
    "if have curl; then fact fetch curl; elif have wget; then fact fetch wget; else fact fetch none; fi",
    "if have sha256sum; then fact sha sha256sum; elif have shasum; then fact sha shasum; else fact sha none; fi",
    "if have tar && have gzip; then fact tar yes; else fact tar no; fi",
    "if [ \"$(uname -s)\" = Linux ]; then",
    "  [ -n \"${XDG_RUNTIME_DIR:-}\" ] || export XDG_RUNTIME_DIR=/run/user/$(id -u)",
    "  if have systemctl && systemctl --user show-environment >/dev/null 2>&1; then fact systemd_user yes; else fact systemd_user no; fi",
    "  if have loginctl; then fact linger \"$(loginctl show-user \"$(id -un)\" -p Linger --value 2>/dev/null || echo unknown)\"; else fact linger unknown; fi",
    "fi",
    "if have tailscale; then fact tailscale yes; else fact tailscale no; fi",
    "if [ -f \"$ROOT/current/node_modules/openmausbot/package.json\" ]; then",
    "  fact installed \"$(sed -n 's/^ *\"version\": *\"\\([0-9.]*\\)\".*/\\1/p' \"$ROOT/current/node_modules/openmausbot/package.json\" | head -n 1)\"",
    "else fact installed none; fi",
    "if [ -f \"$ROOT/port\" ]; then fact port \"$(cat \"$ROOT/port\")\"; P=$(cat \"$ROOT/port\"); else fact port none; P=$PORT; fi",
    "if health \"$P\" | grep -q '\"app\":\"openmausbot\"'; then fact running yes; else fact running no; fi",
    "say done",
  ].join("\n") + "\n";
}

/** What the checks printed, keyed. */
export function parseFacts(text) {
  const facts = {};
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^@@fact ([a-z_]+)=(.*)$/.exec(line);
    if (match) facts[match[1]] = match[2].trim();
  }
  return facts;
}

/** `linux-x64`-style names, as Node.js names its downloads; null where it publishes none. */
export function nodePlatform(facts) {
  const os = facts.os === "Linux" ? "linux" : facts.os === "Darwin" ? "darwin" : null;
  const arch = facts.arch === "x86_64" || facts.arch === "amd64" ? "x64" : facts.arch === "aarch64" || facts.arch === "arm64" ? "arm64" : null;
  return os && arch ? `${os}-${arch}` : null;
}

/**
 * Whether the install can go ahead, and the one reason when it can't (`blocker`), plus what's worth saying (`notes`).
 * `keep`: how the server keeps running, `systemd` or `launchd`.
 */
export function preflightVerdict(facts) {
  const platform = nodePlatform(facts);
  const notes = [];
  const blocked = (blocker) => ({ ok: false, blocker, notes, platform });
  if (facts.os !== "Linux" && facts.os !== "Darwin") return blocked("os");
  if (!platform) return blocked("arch");
  if (facts.os === "Linux" && facts.libc === "musl") return blocked("musl");
  if (!/^\/[^\n]*$/.test(facts.home ?? "") || facts.home === "/") return blocked("home");
  if (facts.exec === "no") return blocked("noexec");
  // What old versions take counts as free: the install removes them before it needs the room.
  const reclaim = Number(facts.reclaim_mb);
  const disk = Number(facts.disk_mb) + (Number.isFinite(reclaim) && reclaim > 0 ? reclaim : 0);
  const updating = facts.installed && facts.installed !== "none";
  if (Number.isFinite(disk) && disk < (updating ? MIN_FREE_MB / 2 : MIN_FREE_MB)) return blocked("disk");
  if (facts.fetch === "none") return blocked("fetch");
  if (facts.tar === "no" || facts.sha === "none") return blocked("tools");
  if (facts.os === "Linux" && facts.systemd_user !== "yes") return blocked("systemd");
  if (facts.os === "Linux" && facts.linger !== "yes") notes.push("linger");
  if (facts.tailscale === "yes") notes.push("tailscale");
  return { ok: true, keep: facts.os === "Darwin" ? "launchd" : "systemd", notes, platform };
}

/** Node.js and the server package, side by side by version, then `current` pointed at that version. Safe to run again. */
export function installScript({ folder = DEFAULT_INSTALL_FOLDER, version, platform, port = DEFAULT_REMOTE_PORT }) {
  if (!VERSION.test(version ?? "")) throw new Error("version");
  const sha = NODE_PIN.sha256[platform];
  if (!sha) throw new Error("platform");
  if (!validPort(port)) throw new Error("port");
  const name = `node-v${NODE_PIN.version}-${platform}`;
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    `VERSION=${shellQuote(version)}`,
    `NODE_DIR="$ROOT/node/${NODE_PIN.version}"`,
    "mkdir -p \"$ROOT/node\" \"$ROOT/app\" \"$ROOT/data\" \"$ROOT/logs\" || fail folder \"Couldn't create $ROOT\"",
    "chmod 700 \"$ROOT\" \"$ROOT/data\"",
    "if [ ! -x \"$NODE_DIR/bin/node\" ]; then",
    "  say step node",
    "  T=\"$ROOT/node/.download\"; rm -rf \"$T\"; mkdir -p \"$T\"",
    `  get ${shellQuote(`https://nodejs.org/dist/v${NODE_PIN.version}/${name}.tar.gz`)} "$T/node.tar.gz" || fail download "Couldn't download Node.js from nodejs.org"`,
    "  if have sha256sum; then GOT=$(sha256sum \"$T/node.tar.gz\" | cut -d' ' -f1); else GOT=$(shasum -a 256 \"$T/node.tar.gz\" | cut -d' ' -f1); fi",
    `  [ "$GOT" = ${shellQuote(sha)} ] || fail checksum "Node.js download didn't match its checksum"`,
    "  tar -xzf \"$T/node.tar.gz\" -C \"$T\" || fail unpack \"Couldn't unpack Node.js\"",
    `  rm -rf "$NODE_DIR"; mv "$T/${name}" "$NODE_DIR" && rm -rf "$T" || fail unpack "Couldn't unpack Node.js"`,
    "fi",
    "PATH=\"$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\"; export PATH",
    // npm's cache stays in the install folder, never the person's own ~/.npm, and goes once the install is done.
    "npm_config_cache=\"$ROOT/npm-cache\"; export npm_config_cache",
    ...PRUNE_FUNCTIONS,
    // An app version not on npm yet (a release still publishing) installs the newest one there instead.
    "if [ ! -f \"$ROOT/app/$VERSION/node_modules/openmausbot/dist-server/openmausbot.js\" ] && ! npm view \"openmausbot@$VERSION\" version 2>/dev/null | grep -q .; then",
    "  V=$(npm view openmausbot version 2>/dev/null)",
    "  case \"$V\" in ''|*[!0-9.]*) ;; *) VERSION=$V;; esac",
    "fi",
    "APP=\"$ROOT/app/$VERSION\"",
    "if [ ! -f \"$APP/node_modules/openmausbot/dist-server/openmausbot.js\" ]; then",
    "  say step package",
    // Room first: versions nothing points at go before the new one comes in.
    "  prune \"$VERSION\"",
    "  rm -rf \"$APP.partial\"; mkdir -p \"$APP.partial\"",
    "  npm install --prefix \"$APP.partial\" \"openmausbot@$VERSION\" --no-audit --no-fund --omit=dev --loglevel=error >\"$ROOT/logs/install.log\" 2>&1 || fail package \"$(tail -n 4 \"$ROOT/logs/install.log\")\"",
    "  rm -rf \"$APP\"; mv \"$APP.partial\" \"$APP\" || fail package \"Couldn't finish the install\"",
    "fi",
    "if [ -L \"$ROOT/current\" ] && [ \"$(readlink \"$ROOT/current\")\" != \"app/$VERSION\" ]; then ln -sfn \"$(readlink \"$ROOT/current\")\" \"$ROOT/previous\"; fi",
    "ln -sfn \"app/$VERSION\" \"$ROOT/current\"",
    // Only the version now running and the one before it (to go back to) stay.
    "prune",
    "if [ -f \"$ROOT/port\" ]; then P=$(cat \"$ROOT/port\"); else",
    `  P=$(node -e ${shellQuote(PORT_PICKER)} ${port}) || fail port "No free port near ${port}"`,
    "  printf '%s\\n' \"$P\" >\"$ROOT/port\"",
    "fi",
    "fact port \"$P\"",
    "fact node \"$NODE_DIR/bin/node\"",
    "fact version \"$VERSION\"",
    "say done",
  ].join("\n") + "\n";
}

// The server takes its port and the next one (webhooks), so both must be free.
const PORT_PICKER = [
  "const net = require('net');",
  "const free = (p) => new Promise((ok) => { const s = net.createServer().once('error', () => ok(false)).listen(p, '127.0.0.1', () => s.close(() => ok(true))); });",
  "(async () => { const base = Number(process.argv[1]); for (let p = base; p < base + 40; p += 2) if (await free(p) && await free(p + 1)) { console.log(p); return; } process.exit(1); })();",
].join(" ");

function xml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** systemd: a backslash or quote is escaped, `%` is a specifier, `$` expands, inside ExecStart and Environment. */
function systemdQuoted(value) {
  return `"${String(value).replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function assertLine(value) {
  if (/[\r\n\0]/.test(String(value))) throw new Error("a service file value cannot hold a line break");
  return value;
}

/** The paths and command a service runs, from the folder and the facts the checks read. */
export function serviceLayout({ home, folder = DEFAULT_INSTALL_FOLDER, port }) {
  if (!validFolder(folder) || !validPort(port)) throw new Error("layout");
  const root = `${assertLine(home)}/${folder}`;
  const node = `${root}/node/${NODE_PIN.version}/bin/node`;
  const dataDir = `${root}/data`;
  return {
    root, dataDir,
    command: [node, `${root}/current/node_modules/openmausbot/dist-server/openmausbot.js`, "serve", "--port", String(port), "--data-dir", dataDir],
    env: { HOME: home, OMB_DATA_DIR: dataDir, OMB_INSTALLED_BY: "desktop-ssh", PATH: `${root}/node/${NODE_PIN.version}/bin:${home}/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` },
    log: `${root}/logs/service.log`,
  };
}

/** A systemd user unit: runs as the person, needs no root, starts with their user manager (at boot once linger is on). */
export function userSystemdUnit(layout) {
  return [
    "# Written by the MausBot app. Setting the server up again from the app rewrites it.",
    "[Unit]",
    "Description=MausBot server",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=~",
    ...Object.entries(layout.env).map(([key, value]) => `Environment=${systemdQuoted(`${key}=${value}`)}`),
    `ExecStart=${layout.command.map(systemdQuoted).join(" ")}`,
    "Restart=always",
    "RestartSec=3",
    "KillMode=mixed",
    "TimeoutStopSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** A launchd agent in the person's own LaunchAgents: runs at their login and restarts if it stops. */
export function userLaunchdPlist(layout) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${LAUNCHD_SERVER_LABEL}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    ...layout.command.map((arg) => `\t\t<string>${xml(assertLine(arg))}</string>`),
    "\t</array>",
    "\t<key>EnvironmentVariables</key>",
    "\t<dict>",
    ...Object.entries(layout.env).flatMap(([key, value]) => [`\t\t<key>${key}</key>`, `\t\t<string>${xml(assertLine(value))}</string>`]),
    "\t</dict>",
    "\t<key>WorkingDirectory</key>",
    `\t<string>${xml(layout.env.HOME)}</string>`,
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<true/>",
    "\t<key>StandardOutPath</key>",
    `\t<string>${xml(layout.log)}</string>`,
    "\t<key>StandardErrorPath</key>",
    `\t<string>${xml(layout.log)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** A here-document whose end marker can't occur in the text it carries. */
function hereDoc(path, text) {
  let marker = "SERVICE_FILE_END";
  while (text.split("\n").includes(marker)) marker += "_";
  return `cat >${path}.tmp <<'${marker}'\n${text}${text.endsWith("\n") ? "" : "\n"}${marker}\nmv -f ${path}.tmp ${path}`;
}

/** Writes the service file, (re)starts the service and waits for the server to answer. */
export function startScript({ keep, layout, port, waitSeconds = 120 }) {
  if (!validPort(port)) throw new Error("port");
  const lines = [...SCRIPT_HEAD, `P=${port}`, `ROOT=${shellQuote(layout.root)}`, `LOG=${shellQuote(layout.log)}`, "U=$(id -u)"];
  if (keep === "systemd") {
    lines.push(
      "[ -n \"${XDG_RUNTIME_DIR:-}\" ] || export XDG_RUNTIME_DIR=/run/user/$(id -u)",
      "D=\"$HOME/.config/systemd/user\"; mkdir -p \"$D\"",
      hereDoc(`"$D/${SYSTEMD_USER_UNIT}"`, userSystemdUnit(layout)),
      "systemctl --user daemon-reload || fail service \"systemctl --user didn't answer\"",
      `systemctl --user enable ${SYSTEMD_USER_UNIT} >/dev/null 2>&1`,
      `systemctl --user restart ${SYSTEMD_USER_UNIT} || fail service "$(systemctl --user status ${SYSTEMD_USER_UNIT} --no-pager 2>&1 | tail -n 4)"`,
      "if have loginctl; then loginctl enable-linger \"$(id -un)\" >/dev/null 2>&1; fact linger \"$(loginctl show-user \"$(id -un)\" -p Linger --value 2>/dev/null || echo unknown)\"; fi",
    );
  } else if (keep === "launchd") {
    lines.push(
      "D=\"$HOME/Library/LaunchAgents\"; mkdir -p \"$D\"",
      hereDoc(`"$D/${LAUNCHD_SERVER_LABEL}.plist"`, userLaunchdPlist(layout)),
      `launchctl bootout "gui/$U/${LAUNCHD_SERVER_LABEL}" >/dev/null 2>&1 || launchctl bootout "user/$U/${LAUNCHD_SERVER_LABEL}" >/dev/null 2>&1`,
      `launchctl bootstrap "gui/$U" "$D/${LAUNCHD_SERVER_LABEL}.plist" 2>/dev/null || launchctl bootstrap "user/$U" "$D/${LAUNCHD_SERVER_LABEL}.plist" || fail service "launchctl couldn't start it"`,
    );
  } else throw new Error("keep");
  const restart = keep === "systemd"
    ? `systemctl --user restart ${SYSTEMD_USER_UNIT}`
    : `launchctl kickstart -k "gui/$U/${LAUNCHD_SERVER_LABEL}" 2>/dev/null || launchctl kickstart -k "user/$U/${LAUNCHD_SERVER_LABEL}"`;
  const logTail = keep === "systemd"
    ? `$(journalctl --user -u ${SYSTEMD_USER_UNIT} -n 6 --no-pager 2>/dev/null || tail -n 6 "$LOG" 2>/dev/null)`
    : "$(tail -n 6 \"$LOG\" 2>/dev/null)";
  lines.push(
    "say step wait",
    `answers() { i=0; while [ $i -lt $1 ]; do H=$(health "$P"); case "$H" in *'"app":"openmausbot"'*) fact health "$H"; return 0;; esac; sleep 2; i=$((i+1)); done; return 1; }`,
    `if answers ${Math.max(1, Math.round(waitSeconds / 2))}; then say done; exit 0; fi`,
    `TAIL="${logTail}"`,
    // An update whose new version doesn't start goes back to the version that ran before it.
    "if [ -L \"$ROOT/previous\" ] && [ \"$(readlink \"$ROOT/previous\")\" != \"$(readlink \"$ROOT/current\")\" ]; then",
    "  ln -sfn \"$(readlink \"$ROOT/previous\")\" \"$ROOT/current\"",
    `  ${restart} >/dev/null 2>&1`,
    `  answers ${Math.max(1, Math.round(waitSeconds / 4))}`,
    "  fail rolledBack \"$TAIL\"",
    "fi",
    "fail start \"$TAIL\"",
  );
  return lines.join("\n") + "\n";
}

/** Stops and removes the service. The data stays unless `removeData`. */
export function uninstallScript({ folder = DEFAULT_INSTALL_FOLDER, removeData = false }) {
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    "if [ \"$(uname -s)\" = Darwin ]; then",
    "  U=$(id -u)",
    `  launchctl bootout "gui/$U/${LAUNCHD_SERVER_LABEL}" >/dev/null 2>&1 || launchctl bootout "user/$U/${LAUNCHD_SERVER_LABEL}" >/dev/null 2>&1`,
    `  rm -f "$HOME/Library/LaunchAgents/${LAUNCHD_SERVER_LABEL}.plist"`,
    "else",
    "  [ -n \"${XDG_RUNTIME_DIR:-}\" ] || export XDG_RUNTIME_DIR=/run/user/$(id -u)",
    `  systemctl --user disable --now ${SYSTEMD_USER_UNIT} >/dev/null 2>&1`,
    `  rm -f "$HOME/.config/systemd/user/${SYSTEMD_USER_UNIT}"`,
    "  systemctl --user daemon-reload >/dev/null 2>&1",
    "fi",
    removeData
      ? "rm -rf \"$ROOT\""
      : "rm -rf \"$ROOT/app\" \"$ROOT/node\" \"$ROOT/npm-cache\" \"$ROOT/current\" \"$ROOT/previous\" \"$ROOT/port\"",
    "say done",
  ].join("\n") + "\n";
}

/** One line a script printed: a step it began, a fact, the end, or why it stopped. */
export function parseLine(line) {
  const step = /^@@step ([a-z]+)$/.exec(line);
  if (step) return { kind: "step", step: step[1] };
  if (line === "@@done") return { kind: "done" };
  const failed = /^@@fail ([A-Za-z]+) ?(.*)$/.exec(line);
  if (failed) return { kind: "fail", code: failed[1], detail: redact(failed[2]) };
  const fact = /^@@fact ([a-z_]+)=(.*)$/.exec(line);
  if (fact) return { kind: "fact", key: fact[1], value: fact[2] };
  return null;
}

/** Pairing codes, session and pairing tokens out of anything shown or copied. */
export function redact(text) {
  return String(text)
    .replace(/\bomb_[a-z]+_[A-Za-z0-9_-]{8,}/g, "omb_…")
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, "····-····-····");
}

/** ssh's own words for why a connection failed, as one of the things the person can do something about. */
export function sshProblem(stderr) {
  const text = String(stderr);
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) return "hostKey";
  if (/Permission denied|Too many authentication failures|no mutual signature/i.test(text)) return "auth";
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return "resolve";
  if (/Connection refused/i.test(text)) return "refused";
  if (/timed out|No route to host|Network is unreachable|Connection closed by|closed by remote host|Connection reset/i.test(text)) return "unreachable";
  return "other";
}
