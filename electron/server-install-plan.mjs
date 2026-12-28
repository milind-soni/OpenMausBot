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
/** A version as npm publishes this app's: x.y.z, maybe with a pre-release. Safe in a path and between single quotes. */
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/;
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

/** One install, whatever name reached it: a hash of the random id the install wrote there once (`$ROOT/install-id`,
 * kept across updates and repairs) and the remote user. Null when there is no such id. The folder is compared beside
 * it. Never the machine's own id or host keys: machines cloned from one template share those. */
export function installKey(facts) {
  const id = /^[0-9a-f]{32}$/.test(facts?.install_id ?? "") ? facts.install_id : "";
  const user = USER.test(facts?.user ?? "") ? facts.user : "";
  if (!id || !user) return null;
  return createHash("sha256").update(`${id}\n${user}`).digest("hex").slice(0, 32);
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
  // Each line is written from a subshell: once nobody reads them (the session gone), a failed write must not stay in
  // the shell's buffer for a later $(...) to pick up as part of a value.
  "say() { (printf '@@%s\\n' \"$*\") 2>/dev/null; }",
  "fact() { (printf '@@fact %s=%s\\n' \"$1\" \"$2\") 2>/dev/null; }",
  "fail() { (printf '@@fail %s %s\\n' \"$1\" \"$(printf '%s' \"${2:-}\" | tr '\\n' ' ' | cut -c1-600)\") 2>/dev/null; exit 1; }",
  "have() { command -v \"$1\" >/dev/null 2>&1; }",
  // A download that stalls (under 50 KB/s for 30 s) or runs past 15 minutes stops and is tried again, up to 3 more times.
  "get() { if have curl; then curl -fsSL --connect-timeout 20 --speed-limit 51200 --speed-time 30 --max-time 900 --retry 3 --retry-delay 3 -o \"$2\" \"$1\"; elif have wget; then wget -q -T 30 -t 4 -O \"$2\" \"$1\"; else return 1; fi; }",
  "health() { if have curl; then curl -fsS -m 3 \"http://127.0.0.1:$1/api/health\" 2>/dev/null; elif have wget; then wget -q -T 3 -O - \"http://127.0.0.1:$1/api/health\" 2>/dev/null; fi; }",
];

function rootLine(folder) {
  if (!validFolder(folder)) throw new Error("install folder");
  return `ROOT="$HOME"/${shellQuote(folder)}`;
}

/**
 * `olds [keep]`: the versions in `$ROOT/app` that neither `current` nor `previous` resolves to (nor `keep`), one path a
 * line, with any half-finished install. It fails closed: nothing at all unless `current` is a link that resolves to a
 * folder right inside `$ROOT/app`, and `previous` is absent, dangling or the same. Only names that are strictly a version
 * (`1.2.3`, or `1.2.3.partial`) are ever listed. `prune [keep]` removes them and the npm cache the install used.
 * `inapp <link>`: the version folder a link resolves to inside `$ROOT/app`, or a failure.
 */
const PRUNE_FUNCTIONS = [
  "inapp() {",
  "  [ -L \"$1\" ] && [ -d \"$1\" ] || return 1",
  "  _a=$(cd -P \"$ROOT/app\" 2>/dev/null && pwd) && _d=$(cd -P \"$1\" 2>/dev/null && pwd) || return 1",
  "  case \"$_d\" in \"$_a\"/*) ;; *) return 1;; esac",
  "  _n=${_d#\"$_a\"/}; case \"$_n\" in ''|*/*) return 1;; esac",
  "  printf '%s\\n' \"$_n\"",
  "}",
  "isversion() { case \"$1\" in *[!0-9.]*|.*|*.|*..*|*.*.*.*) return 1;; *.*.*) return 0;; esac; return 1; }",
  "olds() {",
  "  CUR=$(inapp \"$ROOT/current\") || return 0",
  "  PREV=; if [ -e \"$ROOT/previous\" ]; then PREV=$(inapp \"$ROOT/previous\") || return 0; fi",
  "  for d in \"$ROOT\"/app/*; do",
  "    [ -d \"$d\" ] && [ ! -L \"$d\" ] || continue",
  "    n=${d##*/}; b=${n%.partial}",
  "    isversion \"$b\" || continue",
  "    [ \"$b\" = \"$CUR\" ] || [ \"$b\" = \"$PREV\" ] || [ \"$b\" = \"${1:-}\" ] || printf '%s\\n' \"$d\"",
  "  done",
  "}",
  "prune() { olds \"${1:-}\" | while IFS= read -r d; do rm -rf \"$d\"; done; rm -rf \"$ROOT/npm-cache\"; }",
];

/**
 * `takelock <tries>`: one setup or uninstall at a time in the install folder. The lock holds the pid that took it and
 * that process's start time (`pstart`: from /proc, or `ps` in the C locale and UTC, so a client's forwarded LANG or TZ
 * never changes it). It is stale once that process is gone or the pid names another process; when there is no pid, or
 * either start time can't be read (a busybox ps), once it is over 30 minutes old. Another run's live lock makes this one wait, trying
 * `tries` times 2 s apart, then stop with `busy`. Let go on exit, and only while it is still this run's own.
 * `gone`: the ssh session that runs this script has ended (a hang-up, or nothing left to read what it prints). It
 * writes from a subshell, so a failed write never stays buffered for a later command substitution to pick up.
 */
const LOCK_FUNCTIONS = [
  "pstart() {",
  "  if [ -r \"/proc/$1/stat\" ]; then",
  "    _t=$(cat \"/proc/$1/stat\" 2>/dev/null) || return 0; _t=${_t##*) }",
  "    set -f; set -- $_t; set +f; [ $# -ge 20 ] && printf 'proc %s\\n' \"${20}\"",
  "  else LC_ALL=C TZ=UTC0 ps -o lstart= -p \"$1\" 2>/dev/null; fi",
  "}",
  "takelock() {",
  "  LOCK=\"$ROOT/.lock\"; _i=0",
  "  while ! mkdir \"$LOCK\" 2>/dev/null; do",
  "    _o=$(cat \"$LOCK/pid\" 2>/dev/null); case \"$_o\" in *[!0-9]*) _o=;; esac",
  "    _stale=; _old=; [ -n \"$(find \"$LOCK\" -prune -mmin +30 2>/dev/null)\" ] && _old=1",
  "    if [ -n \"$_o\" ]; then",
  "      if ! kill -0 \"$_o\" 2>/dev/null; then _stale=1",
  "      else",
  "        _s=$(cat \"$LOCK/start\" 2>/dev/null); _n=$(pstart \"$_o\")",
  "        if [ -n \"$_s\" ] && [ -n \"$_n\" ]; then [ \"$_n\" = \"$_s\" ] || _stale=1; else _stale=$_old; fi",
  "      fi",
  "    else _stale=$_old",
  "    fi",
  "    if [ -n \"$_stale\" ]; then mv \"$LOCK\" \"$LOCK.stale.$$\" 2>/dev/null && rm -rf \"$LOCK.stale.$$\"; continue; fi",
  "    _i=$((_i+1)); [ \"$_i\" -lt \"$1\" ] || fail busy \"Another setup is running there\"",
  "    sleep 2",
  "  done",
  "  trap 'read -r _p <\"$LOCK/pid\" 2>/dev/null && [ \"$_p\" = \"$$\" ] && rm -rf \"$LOCK\"' EXIT",
  "  pstart $$ >\"$LOCK/start\"; date +%s >\"$LOCK/time\"; printf '%s\\n' \"$$\" >\"$LOCK/pid\"",
  "}",
  "gone() { [ -n \"${GONE:-}\" ] || ! (printf '@@alive\\n') 2>/dev/null; }",
];

/** Reads the machine without changing it, beyond making the install folder and a test file there it removes at once.
 * Prints one `@@fact key=value` per line. */
export function preflightScript({ folder = DEFAULT_INSTALL_FOLDER, port = DEFAULT_REMOTE_PORT, version = null } = {}) {
  if (!validPort(port)) throw new Error("port");
  if (version !== null && !VERSION.test(version)) throw new Error("version");
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    `PORT=${port}`,
    // The version this app installs: a folder of it already there is kept, so it isn't room to count.
    `VERSION=${shellQuote(version ?? "")}`,
    "fact os \"$(uname -s 2>/dev/null)\"",
    "fact arch \"$(uname -m 2>/dev/null)\"",
    "fact home \"$HOME\"",
    "fact user \"$(id -un 2>/dev/null)\"",
    "fact uid \"$(id -u 2>/dev/null)\"",
    "if ls /lib/ld-musl-* >/dev/null 2>&1; then fact libc musl; else fact libc glibc; fi",
    "mkdir -p \"$ROOT\" 2>/dev/null; fact disk_mb \"$(df -Pk \"$ROOT\" 2>/dev/null | awk 'NR==2 {print int($4/1024)}')\"",
    // Old versions and a leftover npm cache the install removes count as free: a disk filled by them isn't refused.
    ...PRUNE_FUNCTIONS,
    "fact reclaim_mb \"$({ olds \"$VERSION\"; [ -d \"$ROOT/npm-cache\" ] && printf '%s\\n' \"$ROOT/npm-cache\"; } | while IFS= read -r d; do du -sk \"$d\" 2>/dev/null; done | awk '{s += $1} END {print int(s/1024)}')\"",
    // A home mounted noexec takes the files and then can't run Node.js from them.
    "X=\"$ROOT/.exec-check\"",
    "if printf '#!/bin/sh\\necho ok\\n' >\"$X\" 2>/dev/null && chmod 700 \"$X\" 2>/dev/null; then if [ \"$(\"$X\" 2>/dev/null)\" = ok ]; then fact exec yes; else fact exec no; fi; else fact exec unknown; fi; rm -f \"$X\"",
    // Which install this is, whatever name reached it: the id the install wrote there once.
    "fact install_id \"$(head -c 64 \"$ROOT/install-id\" 2>/dev/null | tr -cd '0-9a-f')\"",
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
    "  fact installed \"$(sed -n 's/^ *\"version\": *\"\\([0-9A-Za-z.+-]*\\)\".*/\\1/p' \"$ROOT/current/node_modules/openmausbot/package.json\" | head -n 1)\"",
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

/**
 * Node.js and the server package, side by side by version, then `current` pointed at that version. Safe to run again,
 * and one at a time: a second run while one is still going there (an earlier one whose ssh connection dropped) waits a
 * little, then stops with `busy`. A dropped connection doesn't stop it halfway. `floor`: the version there now, which
 * it never installs below.
 */
export function installScript({ folder = DEFAULT_INSTALL_FOLDER, version, platform, port = DEFAULT_REMOTE_PORT, floor = null, lockWaitSeconds = 30 }) {
  if (!VERSION.test(version ?? "")) throw new Error("version");
  if (floor !== null && !VERSION.test(floor)) throw new Error("floor");
  const lockTries = Math.max(1, Math.ceil(Number(lockWaitSeconds) / 2) || 1);
  const sha = NODE_PIN.sha256[platform];
  if (!sha) throw new Error("platform");
  if (!validPort(port)) throw new Error("port");
  const name = `node-v${NODE_PIN.version}-${platform}`;
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    `VERSION=${shellQuote(version)}`,
    `FLOOR=${shellQuote(floor ?? "")}`,
    `NODE_DIR="$ROOT/node/${NODE_PIN.version}"`,
    // A hang-up (Cancel, or the connection dropping) doesn't stop a download halfway: it finishes, then the run stops
    // before switching `current`, so the next run does the switch, start, health check and rollback.
    "GONE=; trap 'GONE=1' HUP; trap '' PIPE",
    "mkdir -p \"$ROOT/node\" \"$ROOT/app\" \"$ROOT/data\" \"$ROOT/logs\" || fail folder \"Couldn't create $ROOT\"",
    "chmod 700 \"$ROOT\" \"$ROOT/data\"",
    ...LOCK_FUNCTIONS,
    `takelock ${lockTries}`,
    // current and previous are links this script made; a real folder there (a copy) is never written into or pruned.
    "for L in current previous; do if [ -e \"$ROOT/$L\" ] && [ ! -L \"$ROOT/$L\" ]; then fail folder \"$ROOT/$L isn't a link the install made. Move it away, then try again\"; fi; done",
    // Which install this is, whatever name reaches it: written once, kept across updates and repairs.
    "if ! grep -qx '[0-9a-f]\\{32\\}' \"$ROOT/install-id\" 2>/dev/null; then",
    "  I=$(od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \\n')",
    "  case \"$I\" in *[!0-9a-f]*) ;; ????????????????????????????????) printf '%s\\n' \"$I\" >\"$ROOT/install-id.tmp\" && mv -f \"$ROOT/install-id.tmp\" \"$ROOT/install-id\";; esac",
    "fi",
    "fact install_id \"$(head -c 64 \"$ROOT/install-id\" 2>/dev/null | tr -cd '0-9a-f')\"",
    "if [ ! -x \"$NODE_DIR/bin/node\" ]; then",
    "  say step node",
    "  T=\"$ROOT/node/.download\"; rm -rf \"$T\"; mkdir -p \"$T\"",
    `  (trap '' HUP; get ${shellQuote(`https://nodejs.org/dist/v${NODE_PIN.version}/${name}.tar.gz`)} "$T/node.tar.gz") || fail download "Couldn't download Node.js from nodejs.org"`,
    "  if have sha256sum; then GOT=$(sha256sum \"$T/node.tar.gz\" | cut -d' ' -f1); else GOT=$(shasum -a 256 \"$T/node.tar.gz\" | cut -d' ' -f1); fi",
    `  [ "$GOT" = ${shellQuote(sha)} ] || fail checksum "Node.js download didn't match its checksum"`,
    "  tar -xzf \"$T/node.tar.gz\" -C \"$T\" || fail unpack \"Couldn't unpack Node.js\"",
    `  rm -rf "$NODE_DIR"; mv "$T/${name}" "$NODE_DIR" && rm -rf "$T" || fail unpack "Couldn't unpack Node.js"`,
    "fi",
    "PATH=\"$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\"; export PATH",
    // npm's cache stays in the install folder, never the person's own ~/.npm, and goes once the install is done.
    "npm_config_cache=\"$ROOT/npm-cache\"; export npm_config_cache",
    ...PRUNE_FUNCTIONS,
    "present() { [ -f \"$ROOT/app/$1/node_modules/openmausbot/dist-server/openmausbot.js\" ]; }",
    // `atleast a b`: a is b or newer, by the same semver order as here.
    `atleast() { node -e ${shellQuote(`process.exit((${compareVersions.toString()})(process.argv[1], process.argv[2]) >= 0 ? 0 : 1);`)} "$1" "$2"; }`,
    // An app version not on npm yet (a release still publishing) installs the newest one there instead, never one older
    // than the version there now: that one is repaired as it is, or the run stops when it can't be.
    "if ! present \"$VERSION\" && ! npm view \"openmausbot@$VERSION\" version 2>/dev/null | grep -q .; then",
    "  V=$(npm view openmausbot version 2>/dev/null)",
    "  isversion \"$V\" || V=",
    "  if [ -n \"$V\" ] && { [ -z \"$FLOOR\" ] || atleast \"$V\" \"$FLOOR\"; }; then VERSION=$V",
    "  elif [ -n \"$FLOOR\" ] && present \"$FLOOR\"; then VERSION=$FLOOR",
    "  elif [ -n \"$FLOOR\" ]; then fail newerMissing \"$FLOOR isn't on npm and an older version is never installed over it\"",
    "  fi",
    "fi",
    "APP=\"$ROOT/app/$VERSION\"",
    "if ! present \"$VERSION\"; then",
    "  say step package",
    // Room first: versions nothing points at go before the new one comes in.
    "  prune \"$VERSION\"",
    "  rm -rf \"$APP.partial\"; mkdir -p \"$APP.partial\"",
    "  (trap '' HUP; exec npm install --prefix \"$APP.partial\" \"openmausbot@$VERSION\" --no-audit --no-fund --omit=dev --loglevel=error) >\"$ROOT/logs/install.log\" 2>&1 || fail package \"$(tail -n 4 \"$ROOT/logs/install.log\")\"",
    "  rm -rf \"$APP\"; mv \"$APP.partial\" \"$APP\" || fail package \"Couldn't finish the install\"",
    "fi",
    // Nobody is there any more to start it and check it answers: leave app/$VERSION ready for the next run.
    "if gone; then exit 3; fi",
    "if C=$(inapp \"$ROOT/current\") && [ \"$C\" != \"$VERSION\" ]; then ln -sfn \"app/$C\" \"$ROOT/previous\"; fi",
    "ln -sfn \"app/$VERSION\" \"$ROOT/current\"",
    "[ \"$(inapp \"$ROOT/current\")\" = \"$VERSION\" ] || fail folder \"Couldn't point $ROOT/current at app/$VERSION\"",
    // Only the version now running and the one before it (to go back to) stay.
    "prune \"$VERSION\"",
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
    "RestartPreventExitStatus=78", // a start that needs a person's choice is not started again in a loop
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

/** Stops and removes the service. The data stays unless `removeData`. Waits for a setup running there, like another
 * setup does (`busy`). */
export function uninstallScript({ folder = DEFAULT_INSTALL_FOLDER, removeData = false, lockWaitSeconds = 30 }) {
  const lockTries = Math.max(1, Math.ceil(Number(lockWaitSeconds) / 2) || 1);
  return [
    ...SCRIPT_HEAD,
    rootLine(folder),
    ...LOCK_FUNCTIONS,
    `if [ -d "$ROOT" ]; then takelock ${lockTries}; fi`,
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
      : "rm -rf \"$ROOT/app\" \"$ROOT/node\" \"$ROOT/npm-cache\" \"$ROOT/current\" \"$ROOT/previous\" \"$ROOT/port\" \"$ROOT/install-id\"",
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
