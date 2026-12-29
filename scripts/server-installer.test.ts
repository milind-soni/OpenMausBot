import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { BOX_WARN_ONLY_CHECKS } from "../shared/bot-sandbox.ts";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "deploy", "install.sh");
const script = readFileSync(SCRIPT, "utf8");
const posix = process.platform !== "win32";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOKEN = "t0ken-of-the-registry";
const CODE = "ABCD-1234-EFGH";
const BOX_PASSED = '{"box":"bwrap","total":31,"passed":31,"failed":[],"results":[{"id":"config-hidden","ok":true},{"id":"messages-db-hidden","ok":true}]}';
const BOX_FAILED = '{"box":"bwrap","total":31,"passed":30,"failed":["config-hidden"],"results":[{"id":"config-hidden","ok":false}]}';
const FILES = "https://raw.githubusercontent.com/milind-soni/OpenMausBot";
const SOURCE = `${FILES}/v0.1.151`;
const REAL_TOOLS = ["sed", "awk", "grep", "cat", "head", "tail", "tr", "sort", "cut", "mkdir", "mktemp", "chmod", "chown", "mv", "rm", "dirname", "sh", "stat", "install", "find"];

/** A server that passes every check: Ubuntu 24.04, x86-64, 4 cores, 8 GB, 80 GB free, Docker 27, free ports, a domain that points here. */
const HEALTHY = {
  FAKE_UID: "0", FAKE_ARCH: "x86_64", FAKE_CPUS: "4", FAKE_FREE_GB: "80", FAKE_DOCKER: "27.3.1", FAKE_SECURITY: '["name=apparmor","name=seccomp,profile=builtin"]',
  FAKE_COMPOSE: "0", FAKE_PUBLIC_IP: "203.0.113.7", FAKE_LOCAL_IP: "10.0.0.5", FAKE_DNS: "203.0.113.7", FAKE_NOW: "1794268800", FAKE_THEIRS: "1794268790",
  FAKE_STABLE: "404", FAKE_RELEASE: "v0.1.151", FAKE_RELEASE_STATUS: "200", FAKE_HEALTH: "healthy", FAKE_HTTPS: "openmausbot",
  FAKE_IMAGE_ENV: '["PATH=/usr/bin","HOME=/data","OMB_SERVER_IMAGE=1"]', FAKE_BOX_CHECK: BOX_PASSED, FAKE_SOURCE: "published",
};

interface Server {
  env?: Record<string, string>;
  osRelease?: string | null;
  memoryKb?: number;
  userns?: { max?: string; clone?: string };
  /** /sys/module/apparmor/parameters/enabled; null: the kernel has no AppArmor. */
  apparmor?: string | null;
  /** Leave these stand-ins out, as on a server without the tool. */
  without?: string[];
  /** The umask the installer is started with, as a root shell may have it. */
  umask?: string;
  /** More files on the made-up server, by their path under its root (etc/mausbot/...). */
  files?: Record<string, string>;
}

/** Stand-ins for every tool install.sh asks about the machine, written once: what each answers comes from the run's FAKE_ settings. */
const STUBS: Record<string, string> = {
  apparmor_parser: 'echo "apparmor_parser $*" >> "$FAKE_LOG"',
  id: 'echo "$FAKE_UID"',
  uname: 'echo "$FAKE_ARCH"',
  nproc: 'echo "$FAKE_CPUS"',
  sleep: 'echo "sleep $*" >> "$FAKE_LOG"',
  df: 'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/sda1 0 0 $((FAKE_FREE_GB * 1048576)) 10% /"',
  ss: `case "$*" in *":80") printf '%s' "\${FAKE_SS_80:-}" ;; *":443") printf '%s' "\${FAKE_SS_443:-}" ;; *":8798") printf '%s' "\${FAKE_SS_8798:-}" ;; esac`,
  getent: 'for address in ${FAKE_DNS:-}; do echo "$address STREAM $2"; done',
  ip: 'echo "2: eth0    inet $FAKE_LOCAL_IP/24 brd 10.0.0.255 scope global eth0"',
  date: `case "$*" in
  "-u +%s") echo "$FAKE_NOW" ;;
  "-u -d "*) echo "$FAKE_THEIRS" ;;
  "-u +%Y") echo "\${FAKE_YEAR:-2026}" ;;
  *) echo "2026-11-10 12:00" ;;
esac`,
  curl: `echo "curl $*" >> "$FAKE_LOG"
blocked() { case " \${FAKE_BLOCKED:-} " in *" $1 "*) return 0 ;; esac; return 1; }
case "$*" in
  *"-K -"*releases/latest*) cat >> "$FAKE_LOG.stdin"; [ -z "\${FAKE_TOKEN_REFUSED:-}" ] || exit 22; printf '{\\n  "tag_name": "%s",\\n  "name": "x"\\n}\\n' "$FAKE_RELEASE" ;;
  *"-K - -fsSL"*) cat >> "$FAKE_LOG.stdin"
    case "$*" in
      */manifests/sha256:*) printf '%s' "\${FAKE_MANIFEST:-}" ;;
      */manifests/*) printf '%s' "\${FAKE_INDEX:-}" ;;
      */blobs/*) printf '%s' "\${FAKE_CONFIG:-}" ;;
    esac ;;
  *"-K -"*) cat >> "$FAKE_LOG.stdin"
    if blocked ghcr.io; then exit 7; fi
    case "$*" in */manifests/stable) printf '%s' "$FAKE_STABLE" ;; *) printf '%s' "$FAKE_RELEASE_STATUS" ;; esac ;;
  *cdn-cgi/trace*) printf 'fl=1\\nip=%s\\nts=1\\n' "$FAKE_PUBLIC_IP" ;;
  "-sSI "*) printf 'HTTP/2 405\\r\\ndate: Tue, 10 Nov 2026 12:00:00 GMT\\r\\n' ;;
  *ghcr.io/token*) if blocked ghcr.io; then exit 7; fi; printf '{"token":"${TOKEN}"}' ;;
  *releases/latest*) printf '{\\n  "tag_name": "%s",\\n  "name": "x"\\n}\\n' "$FAKE_RELEASE" ;;
  *--resolve*) printf '%s' "\${FAKE_HTTPS:-}" ;;
  *"/install.sh -o "*) exit 22 ;;
  *"${FILES}/"*" -o "*) case "$*" in
      *"${FILES}/main/"*) [ "$FAKE_SOURCE" = published ] || [ "$FAKE_SOURCE" = main-only ] || exit 22 ;;
      *) [ "$FAKE_SOURCE" = published ] || exit 22 ;;
    esac
    for last; do :; done
    case "$*" in
      *deploy/box/prepare-host.sh*) printf '#!/bin/sh\\necho "prepare-host\${1:+ $1} profiles=$MAUSBOT_PROFILES_DIR" >> "$FAKE_LOG"\\nexit "\${FAKE_PREPARE:-0}"\\n' > "$last" ;;
      *deploy/update-runner.sh*) printf '#!/bin/sh\\necho "update-runner $*" >> "$FAKE_LOG"\\nexit "\${FAKE_RUNNER:-0}"\\n' > "$last" ;;
      *) printf 'the repository file\\n' > "$last" ;;
    esac ;;
  *"get.docker.com -o "*) exit 22 ;;
  *) for last; do :; done
    host=$(printf '%s' "$last" | sed -e 's#^[a-z]*://##' -e 's#/.*##')
    if blocked "$host"; then exit 7; fi ;;
esac`,
  docker: `echo "docker $*" >> "$FAKE_LOG"
case "$*" in
  "version --format"*) [ -n "$FAKE_DOCKER" ] || exit 1; echo "$FAKE_DOCKER" ;;
  "info --format {{json .SecurityOptions}}") echo "$FAKE_SECURITY" ;;
  "info --format {{.DockerRootDir}}") echo /nonexistent/docker ;;
  "compose version") exit "$FAKE_COMPOSE" ;;
  "ps -q --filter label=com.docker.compose.project=openmausbot --filter publish="*) printf '%s' "\${FAKE_OURS:-}" ;;
  "ps -aq --filter name=mausbot-connector") printf '%s' "\${FAKE_CONNECTOR:-}" ;;
  "run --rm --network none --entrypoint id "*" -u") /usr/bin/id -u ;;
  "run --rm --network none --entrypoint id "*" -g") /usr/bin/id -g ;;
  compose*" ps -q omb") echo c1 ;;
  compose*" ps -a -q omb") printf '%s' "\${FAKE_CONTAINER-c1}" ;;
  "image inspect -f {{json .Config.Env}} "*) echo "$FAKE_IMAGE_ENV" ;;
  "image inspect -f {{.Id}} "*) printf '%s' "\${FAKE_IMAGE_ID:-}" ;;
  "volume inspect "*) exit "\${FAKE_NO_COPY:-0}" ;;
  "image inspect -f {{index .Config.Labels "*) echo "\${FAKE_IMAGE_VERSION-v0.1.151}" ;;
  "compose exec -T omb node dist-server/bot-box/box-check.js --public=none") echo "$FAKE_BOX_CHECK"; case "$FAKE_BOX_CHECK" in *'"failed":[]'*) ;; *) exit 1 ;; esac ;;
  "inspect --format {{.State.Health.Status}} c1") echo "$FAKE_HEALTH" ;;
  "inspect -f {{.Config.Image}} c1") printf '%s' "\${FAKE_RUNNING_IMAGE:-}" ;;
  "compose exec -T omb curl -sf http://127.0.0.1:8799/api/edition") printf '%s' "\${FAKE_EDITION:-}" ;;
esac`,
};

let stubs = "";
beforeAll(() => {
  stubs = mkdtempSync(join(tmpdir(), "omb-server-install-stubs-"));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(stubs, name), 0o755);
  }
});
afterAll(() => rmSync(stubs, { recursive: true, force: true }));

/** Runs install.sh on a made-up server: only the stand-ins and a few plain tools on its PATH, and its files under a folder of the test's. */
function run(args: string[], server: Server = {}, kept?: { dir: string }) {
  const dir = kept?.dir ?? mkdtempSync(join(tmpdir(), "omb-server-install-"));
  if (!kept) dirs.push(dir);
  const bin = join(dir, "bin");
  const sysroot = join(dir, "sysroot");
  const install = join(dir, "opt", "openmausbot");
  const log = join(dir, "calls.log");
  rmSync(bin, { recursive: true, force: true });
  rmSync(log, { force: true });
  rmSync(sysroot, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "opt"), { recursive: true });
  for (const name of REAL_TOOLS) {
    const found = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map((folder) => join(folder, name)).find((path) => existsSync(path));
    if (found) symlinkSync(found, join(bin, name));
  }
  for (const name of Object.keys(STUBS)) if (!server.without?.includes(name)) symlinkSync(join(stubs, name), join(bin, name));
  mkdirSync(join(sysroot, "etc"), { recursive: true });
  mkdirSync(join(sysroot, "proc", "sys", "user"), { recursive: true });
  mkdirSync(join(sysroot, "proc", "sys", "kernel"), { recursive: true });
  mkdirSync(join(sysroot, "sys", "module", "apparmor", "parameters"), { recursive: true });
  if (server.apparmor !== null) writeFileSync(join(sysroot, "sys", "module", "apparmor", "parameters", "enabled"), `${server.apparmor ?? "Y"}\n`);
  if (server.osRelease !== null) {
    writeFileSync(join(sysroot, "etc", "os-release"), server.osRelease ?? 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n');
  }
  for (const [path, text] of Object.entries(server.files ?? {})) {
    mkdirSync(join(sysroot, path, ".."), { recursive: true });
    writeFileSync(join(sysroot, path), text);
  }
  writeFileSync(join(sysroot, "proc", "meminfo"), `MemTotal:       ${server.memoryKb ?? 8_100_000} kB\nMemFree:         1000000 kB\n`);
  writeFileSync(join(sysroot, "proc", "sys", "user", "max_user_namespaces"), `${server.userns?.max ?? "63000"}\n`);
  if (server.userns?.clone !== undefined) writeFileSync(join(sysroot, "proc", "sys", "kernel", "unprivileged_userns_clone"), `${server.userns.clone}\n`);
  const command = server.umask ? ["-c", `umask ${server.umask}; exec /bin/sh "$0" "$@"`, SCRIPT, ...args] : [SCRIPT, ...args];
  const result = spawnSync("/bin/sh", command, {
    encoding: "utf8",
    env: { PATH: bin, FAKE_LOG: log, OMB_INSTALL_SYSROOT: sysroot, OMB_INSTALL_DIR: install, MAUSBOT_ADMIN_URL: "https://admin.example.test", ...HEALTHY, ...server.env },
    timeout: 60_000,
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  const fixes = result.stdout.split("\n").filter((line) => line.startsWith("  FIX   ")).map((line) => line.slice(8));
  return { ...result, calls, fixes, dir, install, docker: calls.filter((call) => call.startsWith("docker ")), all: result.stdout + result.stderr };
}

const READS = /^docker (version --format|info --format|compose version$|ps -q --filter)/;

describe.skipIf(!posix)("deploy/install.sh", () => {
  it("is plain POSIX sh, as `curl … | sh` runs it", () => {
    expect(spawnSync("sh", ["-n", SCRIPT]).status).toBe(0);
    const dash = spawnSync("dash", ["-n", SCRIPT]);
    if (!dash.error) expect(dash.status).toBe(0);
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    for (const bashism of [/\[\[/, /\bfunction\s+\w+/, /\blocal\s/, /<<</, /\$\{[A-Za-z_]+\[/, /\bsource\s/, /&>/]) expect(script, String(bashism)).not.toMatch(bashism);
  });

  it("runs nothing when the download is cut off, wherever the cut falls", () => {
    expect(script.trimEnd().split("\n").at(-1)).toBe('main "$@"');
    const lines = script.split("\n");
    const dir = mkdtempSync(join(tmpdir(), "omb-server-install-cut-"));
    dirs.push(dir);
    const marker = join(dir, "ran");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const name of [...REAL_TOOLS.filter((tool) => tool !== "sh"), "docker", "curl", "id", "uname", "nproc", "df", "ss", "getent", "ip", "date", "sleep"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${marker}"\n`);
      chmodSync(join(bin, name), 0o755);
    }
    for (let cut = 1; cut < lines.length - 1; cut += 7) {
      const partial = join(dir, "partial.sh");
      writeFileSync(partial, lines.slice(0, cut).join("\n"));
      spawnSync("/bin/sh", [partial, "--domain", "maus.example.com"], { env: { PATH: bin, OMB_INSTALL_DIR: join(dir, "opt") }, timeout: 20_000 });
      expect(existsSync(marker), `cut after line ${cut}`).toBe(false);
      expect(existsSync(join(dir, "opt")), `cut after line ${cut}`).toBe(false);
    }
  });

  it("--check passes a ready server, names every check, and changes nothing", () => {
    const result = run(["--check", "--domain", "Maus.Example.com"], { env: { FAKE_UID: "1000" } });
    expect(result.all).toContain("This server is ready for MausBot. Nothing was changed.");
    expect(result.status).toBe(0);
    expect(result.fixes).toEqual([]);
    for (const line of [
      "operating system: Ubuntu 24.04.1 LTS", "processor: x86-64", "processor cores: 4", "memory: 7.7 GB", "Docker: 27.3.1, with Compose", "free disk: 80 GB",
      "ports 80 and 443: free", "user namespaces: on", "bots' sandbox: AppArmor is on, so this server can be prepared for it", "DNS: maus.example.com points at this server (203.0.113.7)",
      "outbound: the image registries and Let's Encrypt are reachable", "clock: right", "version: v0.1.151, the newest release",
    ]) expect(result.stdout).toContain(`  ok    ${line}`);
    expect(result.docker.filter((call) => !READS.test(call))).toEqual([]);
    expect(existsSync(result.install)).toBe(false);
    expect(result.calls.some((call) => call.includes("get.docker.com"))).toBe(false);
  });

  it.each<[string, Server, RegExp]>([
    ["Debian", { osRelease: 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nVERSION_ID="12"\nID=debian\n' }, /^This server runs Debian GNU\/Linux 12 \(bookworm\)\. MausBot's installer runs on Ubuntu 22\.04 or 24\.04/],
    ["an old Ubuntu", { osRelease: 'PRETTY_NAME="Ubuntu 20.04.6 LTS"\nVERSION_ID="20.04"\nID=ubuntu\n' }, /^This server runs Ubuntu 20\.04\.6 LTS\./],
    ["no os-release", { osRelease: null }, /operating system can't be identified/],
    ["an ARM processor", { env: { FAKE_ARCH: "aarch64" } }, /^This server's processor is aarch64\..*pick an x86-64 server\.$/],
    ["one core", { env: { FAKE_CPUS: "1" } }, /^This server has 1 processor core\. MausBot needs at least 2/],
    ["2 GB of memory", { memoryKb: 2_000_000 }, /^This server has 1\.9 GB of memory\. MausBot needs a 4 GB server, which shows at least 3\.5 GB here/],
    ["a full disk", { env: { FAKE_FREE_GB: "5" } }, /^This server has only 5 GB free at .*MausBot needs at least 20 GB/],
    ["no curl", { without: ["curl"] }, /^curl isn't installed\. Run: sudo apt-get install -y curl/],
    ["no Docker", { without: ["docker"] }, /^Docker isn't installed\. Run this again with --install-docker/],
    ["Docker stopped", { env: { FAKE_DOCKER: "" } }, /^Docker is installed but not running\. Start it with: sudo systemctl enable --now docker/],
    ["an old Docker", { env: { FAKE_DOCKER: "20.10.24" } }, /^Docker 20\.10\.24 is too old; MausBot needs Docker 24 or newer/],
    ["rootless Docker", { env: { FAKE_SECURITY: '["name=seccomp","name=rootless"]' } }, /^Docker runs in rootless mode here/],
    ["Docker without Compose", { env: { FAKE_COMPOSE: "1" } }, /^Docker is here without its Compose plugin\. Run: sudo apt-get install -y docker-compose-plugin/],
    ["port 80 taken", { env: { FAKE_SS_80: 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6))' } }, /^Port 80 is already in use by nginx\. Stop what uses it \(for example: sudo systemctl disable --now nginx\)/],
    ["port 80 taken by another container", { env: { FAKE_SS_80: 'LISTEN 0 4096 0.0.0.0:80 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))' } }, /^Port 80 is already in use by another Docker container\. Find it with: sudo docker ps/],
    ["port 443 taken by an unnamed program", { env: { FAKE_SS_443: "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*" } }, /^Port 443 is already in use\. Stop what uses it, then run this again\.$/],
    ["a domain with no record", { env: { FAKE_DNS: "" } }, /^maus\.example\.com does not resolve yet\. Add an A record for it pointing at 203\.0\.113\.7/],
    ["a domain that points elsewhere", { env: { FAKE_DNS: "198.51.100.9" } }, /^maus\.example\.com points at 198\.51\.100\.9, not at this server \(203\.0\.113\.7\)\. Change its A record to 203\.0\.113\.7/],
    ["Let's Encrypt blocked", { env: { FAKE_BLOCKED: "acme-v02.api.letsencrypt.org" } }, /^This server can't reach acme-v02\.api\.letsencrypt\.org over HTTPS \(port 443\)\. Allow outbound HTTPS/],
    ["user namespaces off", { userns: { max: "0" } }, /^This server switches off user namespaces, which the bots' sandbox needs\. Run: printf/],
    ["unprivileged user namespaces off", { userns: { clone: "0" } }, /^This server switches off user namespaces/],
    ["no AppArmor", { apparmor: null }, /^This server is missing AppArmor or its tools, which the bots' sandbox needs\. Run: sudo apt-get install -y apparmor {2}then restart the server and run this again; or add --no-sandbox/],
    ["AppArmor without its tools", { without: ["apparmor_parser"] }, /^This server is missing AppArmor or its tools/],
    ["this repository's files blocked", { env: { FAKE_BLOCKED: "raw.githubusercontent.com" } }, /^This server can't reach raw\.githubusercontent\.com over HTTPS/],
    ["a clock an hour off", { env: { FAKE_THEIRS: "1794265200" } }, /^This server's clock is 60 minutes off, so HTTPS certificates will be refused\. Run: sudo timedatectl set-ntp true/],
    ["a release without an image", { env: { FAKE_RELEASE_STATUS: "404" } }, /^MausBot v0\.1\.151 has no server image yet/],
    ["a registry that is throttling", { env: { FAKE_RELEASE_STATUS: "429" } }, /^The image registry ghcr\.io did not say whether it has MausBot v0\.1\.151 \(it answered 429\)\. Run this again in a few minutes\.$/],
    ["the latest tag asked for", { env: { OMB_INSTALL_IMAGE: "ghcr.io/milind-soni/openmausbot:latest" } }, /^OMB_INSTALL_IMAGE names the latest tag/],
  ])("--check on %s prints the one thing to fix", (_name, server, sentence) => {
    const result = run(["--check", "--domain", "maus.example.com"], server);
    expect(result.fixes).toHaveLength(1);
    expect(result.fixes[0]).toMatch(sentence);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fix the 1 line(s) marked FIX above. Nothing was changed.");
    expect(result.docker.filter((call) => !READS.test(call))).toEqual([]);
    expect(existsSync(result.install)).toBe(false);
  });

  it("names every blocked address in one line, and both ghcr.io failures when the registry is cut off", () => {
    const result = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_BLOCKED: "ghcr.io registry-1.docker.io" } });
    expect(result.fixes).toEqual([
      "This server can't reach ghcr.io registry-1.docker.io over HTTPS (port 443). Allow outbound HTTPS to them in your firewall, then run this again.",
      "The image registry ghcr.io did not say which versions exist (it answered 000). Check this server's outbound HTTPS, then run this again.",
    ]);
  });

  it("accepts ports its own install holds, a domain that names a local address, and a skipped DNS check", () => {
    const listening = 'LISTEN 0 4096 0.0.0.0:80 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))';
    const own = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_SS_80: listening, FAKE_SS_443: listening, FAKE_OURS: "c1" } });
    expect(own.fixes).toEqual([]);
    expect(own.stdout).toContain("  ok    ports 80 and 443: held by this install");
    const local = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_DNS: "10.0.0.5" } });
    expect(local.stdout).toContain("DNS: maus.example.com points at this server (10.0.0.5)");
    const skipped = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_DNS: "198.51.100.9", OMB_INSTALL_SKIP_DNS: "1" } });
    expect(skipped.fixes).toEqual([]);
    expect(skipped.stdout).toContain("note  The DNS record of maus.example.com was not checked, as asked.");
  });

  it("refuses a domain, an email or a code that is not one, before anything else", () => {
    for (const [args, sentence] of [
      [["--domain", "https://maus.example.com"], "is not a domain name"],
      [["--domain", "localhost"], "is not a full domain name"],
      [["--domain", "maus.example.com", "--email", "a b@example.com"], "email address doesn't look right"],
      [["--domain", "maus.example.com", "code;rm"], "That code doesn't look right"],
      [["--domain", "maus.example.com", "--dir", "relative"], "--dir needs a full path"],
      [["--frobnicate"], "Unknown option --frobnicate"],
    ] as const) {
      const result = run([...args]);
      expect(result.stderr).toContain(sentence);
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
    }
  });

  it("installs only as root, and only once every check passes", () => {
    const user = run(["--domain", "maus.example.com"], { env: { FAKE_UID: "1000" } });
    expect(user.stderr).toContain("Please run this as root: put sudo before sh, like this: curl -fsSL https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/deploy/install.sh | sudo sh -s -- --domain maus.example.com");
    expect(user.calls).toEqual([]);
    const small = run(["--domain", "maus.example.com"], { env: { FAKE_CPUS: "1" } });
    expect(small.status).toBe(1);
    expect(small.stderr).toContain("This server is not ready: fix the 1 line(s) marked FIX above, then run this again. Nothing was changed.");
    expect(small.docker.filter((call) => !READS.test(call))).toEqual([]);
    expect(existsSync(small.install)).toBe(false);
  });

  it("never installs Docker unasked", () => {
    const result = run(["--domain", "maus.example.com"], { without: ["docker"] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Docker isn't installed. Install it with: curl -fsSL https://get.docker.com | sudo sh  and then run this again, or run this again with --install-docker.");
    expect(result.calls.some((call) => call.includes("get.docker.com -o"))).toBe(false);
    expect(existsSync(result.install)).toBe(false);
    const asked = run(["--domain", "maus.example.com", "--install-docker"], { without: ["docker"] });
    expect(asked.calls.some((call) => call.includes("https://get.docker.com -o"))).toBe(true);
    expect(asked.stderr).toContain("Docker's install script could not be downloaded.");
  });

  it("installs under one folder, pinned to the newest release, and says how the first admin signs in", () => {
    const result = run(["--domain", "maus.example.com", "--email", "owner@example.com"]);
    expect(result.all).toContain("MausBot is running at https://maus.example.com");
    expect(result.status).toBe(0);
    expect(readFileSync(join(result.install, ".env"), "utf8")).toContain("DOMAIN=maus.example.com\nOMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.151\nOMB_SIGNIN_EMAILS=owner@example.com\n");
    expect(statSync(join(result.install, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(result.install, "data")).mode & 0o777).toBe(0o700);
    for (const file of ["compose.yaml", "Caddyfile", "caddy/data", "caddy/config"]) expect(existsSync(join(result.install, file)), file).toBe(true);
    const changes = result.docker.filter((call) => !READS.test(call) && !call.includes(" ps -q omb") && !call.startsWith("docker inspect"));
    expect(changes).toEqual([
      "docker compose pull -q",
      'docker image inspect -f {{index .Config.Labels "org.opencontainers.image.version"}} ghcr.io/milind-soni/openmausbot:v0.1.151',
      "docker image inspect -f {{json .Config.Env}} ghcr.io/milind-soni/openmausbot:v0.1.151",
      'docker image inspect -f {{index .Config.Labels "org.opencontainers.image.version"}} ghcr.io/milind-soni/openmausbot:v0.1.151',
      "docker run --rm --network none --entrypoint id ghcr.io/milind-soni/openmausbot:v0.1.151 -u",
      "docker run --rm --network none --entrypoint id ghcr.io/milind-soni/openmausbot:v0.1.151 -g",
      'docker image inspect -f {{index .Config.Labels "org.opencontainers.image.version"}} ghcr.io/milind-soni/openmausbot:v0.1.151',
      "docker compose up -d --remove-orphans",
      "docker compose exec -T omb node dist-server/bot-box/box-check.js --public=none",
    ]);
    expect(result.stdout).toContain(`  cd ${result.install} && sudo docker compose exec omb openmausbot pair --label "First admin"`);
    // Not a terminal, as here: the admin's sign-in link is not made, so no log holds it, and the output says why.
    expect(result.stdout).toContain("(The link is not made here because this output is not a terminal");
    expect(result.docker.some((call) => call.includes("openmausbot pair"))).toBe(false);
    expect(result.stdout).toContain("Or open https://maus.example.com/pair and sign in with an emailed code as: owner@example.com");
    expect(result.stdout).toContain(`Your data: ${result.install}/data`);
  });

  it("says, before anything is downloaded, when the version it would install has no bots' sandbox", () => {
    const digest = (n: string) => `sha256:${n.repeat(64)}`;
    const registry = (config: string) => ({ env: {
      FAKE_INDEX: JSON.stringify({ manifests: [
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: digest("a"), size: 1, platform: { architecture: "arm64", os: "linux" } },
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: digest("b"), size: 1, platform: { architecture: "amd64", os: "linux" } },
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: digest("c"), size: 1, platform: { architecture: "unknown", os: "unknown" } },
      ] }, null, 2),
      FAKE_MANIFEST: JSON.stringify({ config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: digest("d"), size: 1 }, layers: [] }),
      FAKE_CONFIG: JSON.stringify({ config: { Env: ["PATH=/usr/bin", "HOME=/data", ...(config ? [config] : [])] } }),
    } });
    const without = run(["--check", "--domain", "maus.example.com"], registry(""));
    expect(without.stdout).toContain("  ok    version: v0.1.151, the newest release\n  note  This version has no bots' sandbox");
    expect(without.calls.filter((call) => call.includes("-fsSL")).map((call) => call.replace(/^.* (\S+)$/, "$1"))).toEqual([
      "https://ghcr.io/v2/milind-soni/openmausbot/manifests/v0.1.151",
      `https://ghcr.io/v2/milind-soni/openmausbot/manifests/${digest("b")}`,
      `https://ghcr.io/v2/milind-soni/openmausbot/blobs/${digest("d")}`,
    ]);
    expect(run(["--check", "--domain", "maus.example.com"], registry("OMB_SERVER_IMAGE=1")).stdout).not.toContain("no bots' sandbox");
    // Asked for no sandbox, or a registry that does not say: nothing to add.
    expect(run(["--check", "--domain", "maus.example.com", "--no-sandbox"], registry("")).stdout).not.toContain("no bots' sandbox");
    expect(run(["--check", "--domain", "maus.example.com"]).stdout).not.toContain("no bots' sandbox");
    // An install whose bots run in the sandbox is never moved to a version without it.
    const boxed = run(["--domain", "maus.example.com"]);
    const downgrade = run(["--check", "--domain", "maus.example.com"], registry(""), { dir: boxed.dir });
    expect(downgrade.status).toBe(1);
    expect(downgrade.fixes).toEqual(["This install runs its bots in the sandbox, and the version chosen (v0.1.151) has none, so it would run them without it. Name a version that has it with OMB_INSTALL_IMAGE and run this again; or add --no-sandbox to install without the sandbox, on a server you alone sign in to."]);
  });

  it("reads the newest release without a token, and sends one only when a test run's OMB_INSTALL_GITHUB_TOKEN gives it, never on a command line", () => {
    const stdin = (dir: string) => (existsSync(join(dir, "calls.log.stdin")) ? readFileSync(join(dir, "calls.log.stdin"), "utf8") : "");
    const lookups = (result: { calls: string[] }) => result.calls.filter((call) => call.includes("releases/latest"));
    const PLAIN = "curl -fsS --max-time 15 https://api.github.com/repos/milind-soni/OpenMausBot/releases/latest";
    const WITH_TOKEN = "curl -K - -fsS --max-time 15 https://api.github.com/repos/milind-soni/OpenMausBot/releases/latest";
    const plain = run(["--check", "--domain", "maus.example.com"]);
    expect(plain.stdout).toContain("  ok    version: v0.1.151, the newest release");
    expect(lookups(plain)).toEqual([PLAIN]);
    // Only the registry's pull token goes to curl's standard input.
    expect(stdin(plain.dir).split("\n").filter((line) => line.includes("Authorization") && !line.includes(TOKEN))).toEqual([]);

    const token = run(["--check", "--domain", "maus.example.com"], { env: { OMB_INSTALL_GITHUB_TOKEN: "ghs_apiToken123" } });
    expect(token.stdout).toContain("  ok    version: v0.1.151, the newest release");
    expect(lookups(token)).toEqual([WITH_TOKEN]);
    expect(token.calls.some((call) => call.includes("ghs_apiToken123"))).toBe(false);
    expect(stdin(token.dir)).toContain('header = "Authorization: Bearer ghs_apiToken123"\n');

    // A token GitHub refuses: the lookup is made once more without it, and the version is found.
    const refused = run(["--check", "--domain", "maus.example.com"], { env: { OMB_INSTALL_GITHUB_TOKEN: "ghs_expired", FAKE_TOKEN_REFUSED: "1" } });
    expect(refused.stdout).toContain("  ok    version: v0.1.151, the newest release");
    expect(refused.fixes).toEqual([]);
    expect(lookups(refused)).toEqual([WITH_TOKEN, PLAIN]);
  });

  it("says GitHub's limit can take an hour to reset, and how to name a release instead, when the newest release cannot be read", () => {
    const result = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_RELEASE: "" } });
    expect(result.fixes).toContain("The newest MausBot release could not be read from api.github.com. GitHub limits how often one address may ask, and that limit can take up to an hour to reset. To install now, name a release yourself (see github.com/milind-soni/OpenMausBot/releases): ... | sudo OMB_INSTALL_IMAGE=ghcr.io/milind-soni/openmausbot:vX.Y.Z sh -s -- <the same options>. Otherwise check this server's outbound HTTPS and run this again later.");
  });

  it.each(['abc"def', "abc def", "abc\ndef", "abc\\def", "abc-def"])("never puts a token with anything but letters, digits and _ into curl's config (%j)", (bad) => {
    const result = run(["--check", "--domain", "maus.example.com"], { env: { OMB_INSTALL_GITHUB_TOKEN: bad } });
    expect(result.stdout).toContain("  ok    version: v0.1.151, the newest release");
    expect(result.calls.filter((call) => call.includes("releases/latest"))).toEqual(["curl -fsS --max-time 15 https://api.github.com/repos/milind-soni/OpenMausBot/releases/latest"]);
    expect(existsSync(join(result.dir, "calls.log.stdin")) ? readFileSync(join(result.dir, "calls.log.stdin"), "utf8") : "").not.toContain(bad);
  });

  it("uses the stable channel once it is published, and never the latest tag", () => {
    const result = run(["--domain", "maus.example.com"], { env: { FAKE_STABLE: "200" } });
    expect(result.stdout).toContain("  ok    version: the stable channel");
    expect(readFileSync(join(result.install, ".env"), "utf8")).toContain("OMB_IMAGE=ghcr.io/milind-soni/openmausbot:stable\n");
    expect(script).not.toMatch(/openmausbot:latest/);
    expect(result.calls.some((call) => call.includes("releases/latest"))).toBe(false);
  });

  it("keeps the registry's token and the one-time code out of its output, and the token off every command line", () => {
    const connector = mkdtempSync(join(tmpdir(), "omb-server-install-connector-"));
    dirs.push(connector);
    writeFileSync(join(connector, "install.sh"), `# stands in for mausbot-connector's installer\necho "$MAUSBOT_ADMIN_URL $MAUSBOT_INSTALL_DIR $# $2" > "${connector}/ran"\nprintf '%s' "$1" > "${connector}/code"\n`);
    const result = run(["--domain", "maus.example.com", CODE], { env: { MAUSBOT_CONNECTOR_INSTALLER: join(connector, "install.sh") } });
    expect(result.status).toBe(0);
    expect(result.all).not.toContain(TOKEN);
    expect(result.all).not.toContain(CODE);
    expect(result.calls.join("\n")).not.toContain(TOKEN);
    expect(result.calls.join("\n")).not.toContain(CODE);
    expect(readFileSync(join(result.dir, "calls.log.stdin"), "utf8")).toContain(`header = "Authorization: Bearer ${TOKEN}"`);
    // Customer-run, on this install's own folder: never a second server beside it.
    expect(readFileSync(join(connector, "ran"), "utf8")).toBe(`https://admin.example.test ${result.install} 2 --customer-run\n`);
    expect(readFileSync(join(connector, "code"), "utf8")).toBe(CODE);
  });

  it("with a code, checks that MausBot is reachable and hands the code to the connector's own installer, unchanged", () => {
    const blocked = run(["--check", "--domain", "maus.example.com", CODE], { env: { FAKE_BLOCKED: "admin.example.test" } });
    expect(blocked.fixes).toEqual(["This server can't reach admin.example.test over HTTPS (port 443). Allow outbound HTTPS to them in your firewall, then run this again."]);
    const connectorScript = readFileSync(join(ROOT, "connector", "install.sh"), "utf8");
    expect(connectorScript).toContain("CONNECTOR=mausbot-connector");
    expect(connectorScript).toContain("--install-docker) MAUSBOT_INSTALL_DOCKER=1 ;;");
    expect(connectorScript).toContain('ADMIN_URL="${MAUSBOT_ADMIN_URL:-@MAUSBOT_ADMIN_URL@}"');
    expect(script).toContain('curl -fsSL --max-time 60 "$ADMIN_URL/install.sh"');
    const missing = run(["--domain", "maus.example.com", CODE]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("MausBot is installed and running here, but the connector's installer could not be downloaded from https://admin.example.test. Nothing needs reinstalling");
    expect(existsSync(join(missing.install, "data"))).toBe(true);
  });

  it("passes a licence given as OMB_LICENSE_KEY to the server through .env, never prints it, and keeps it on a re-run", () => {
    const licence = "omb1.eyJ2IjoxfQ.c2lnbmF0dXJlLW9ubHktZm9yLXRlc3Rz";
    const first = run(["--domain", "maus.example.com"], { env: { OMB_LICENSE_KEY: licence } });
    expect(first.status).toBe(0);
    const env = join(first.install, ".env");
    expect(readFileSync(env, "utf8")).toContain(`\nOMB_LICENSE_KEY=${licence}\n`);
    expect(statSync(env).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(first.install, "compose.yaml"), "utf8")).toMatch(/^ {6}OMB_LICENSE_KEY:$/m);
    expect(first.all).not.toContain(licence);
    const second = run([], { env: { FAKE_RELEASE: "v0.1.152" } }, { dir: first.dir });
    expect(second.status).toBe(0);
    expect(readFileSync(env, "utf8").split("\n").filter((line) => line.startsWith("OMB_LICENSE_KEY="))).toEqual([`OMB_LICENSE_KEY=${licence}`]);
    // The paste fallback the installer's header names: license.key in the server's data folder, written as the server's
    // user, readable by it alone, from a file rather than the command line.
    expect(script).toContain(`sudo docker compose exec -T omb sh -c 'umask 077; cat > "$OMB_DATA_DIR/license.key"' < licence.txt`);
  });

  it("says in one line whether the server took the licence, from its own notice, never echoing the licence", () => {
    const licence = "omb1.eyJ2IjoxfQ.c2lnbmF0dXJlLW9ubHktZm9yLXRlc3Rz";
    const refused = run(["--domain", "maus.example.com"], { env: { OMB_LICENSE_KEY: licence,
      FAKE_EDITION: '{"edition":"oss","features":[],"notice":"enterprise layer disabled: OMB_LICENSE_KEY signature does not match any OpenMausBot signing key"}' } });
    expect(refused.status).toBe(0);
    expect(refused.stdout).toContain("  note  The licence was not accepted: enterprise layer disabled: OMB_LICENSE_KEY signature does not match any OpenMausBot signing key\n");
    expect(refused.all).not.toContain(licence);
    const accepted = run(["--domain", "maus.example.com"], { env: { OMB_LICENSE_KEY: licence, FAKE_EDITION: '{"edition":"enterprise","customer":"Acme","features":["admin"]}' } });
    expect(accepted.stdout).toContain("  ok    The licence was accepted.\n");
    const leaky = run(["--domain", "maus.example.com"], { env: { OMB_LICENSE_KEY: licence, FAKE_EDITION: `{"edition":"oss","features":[],"notice":"bad key ${licence}"}` } });
    expect(leaky.all).not.toContain(licence);
    expect(leaky.stdout).toContain("The licence was not accepted: see: cd ");
    const none = run(["--domain", "maus.example.com"], { env: { FAKE_EDITION: '{"edition":"oss","features":[],"notice":"x"}' } });
    expect(none.docker.some((call) => call.includes("/api/edition"))).toBe(false);
  });

  it("refuses an OMB_LICENSE_KEY that is not a licence before changing anything, without echoing it", () => {
    for (const bad of ["not-a-licence", "omb1.only-one-part", "omb1.a.b; rm -rf /", "omb1.a.b\nOMB_IMAGE=evil"]) {
      const result = run(["--domain", "maus.example.com"], { env: { OMB_LICENSE_KEY: bad } });
      expect(result.status, bad).toBe(1);
      expect(result.stderr).toContain("OMB_LICENSE_KEY doesn't look like a MausBot licence.");
      expect(result.all).not.toContain(bad);
      expect(existsSync(result.install), bad).toBe(false);
    }
  });

  it("run again, it repairs its own files and keeps the person's settings and data", () => {
    const first = run(["--domain", "maus.example.com"]);
    expect(first.status).toBe(0);
    const env = join(first.install, ".env");
    writeFileSync(env, `${readFileSync(env, "utf8")}OMB_SIGNIN_SMTP_URL=smtps://mail.example.com\n`);
    writeFileSync(join(first.install, "data", "messages.db"), "chats");
    writeFileSync(join(first.install, "compose.yaml"), "broken");
    const before = statSync(join(first.install, "data"));
    const listening = 'LISTEN 0 4096 0.0.0.0:80 0.0.0.0:* users:(("docker-proxy",pid=9,fd=4))';
    const second = run([], { env: { FAKE_SS_80: listening, FAKE_SS_443: listening, FAKE_OURS: "c1", FAKE_RELEASE: "v0.1.152" } }, { dir: first.dir });
    expect(second.all).toContain("MausBot is running at https://maus.example.com");
    expect(second.status).toBe(0);
    expect(readFileSync(env, "utf8").split("\n").filter((line) => /^[A-Z_]+=/.test(line))).toEqual([
      "OMB_SIGNIN_SMTP_URL=smtps://mail.example.com", "DOMAIN=maus.example.com", "OMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.152", "COMPOSE_FILE=compose.yaml:compose.box.yaml",
    ]);
    expect(readFileSync(join(first.install, "compose.yaml"), "utf8")).toContain("name: openmausbot");
    expect(readFileSync(join(first.install, "data", "messages.db"), "utf8")).toBe("chats");
    const after = statSync(join(first.install, "data"));
    expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    expect(second.docker.some((call) => call.includes("--entrypoint id"))).toBe(false);
  });

  it("says so when the server does not come up, or HTTPS does not answer", () => {
    const sick = run(["--domain", "maus.example.com"], { env: { FAKE_HEALTH: "starting", OMB_INSTALL_HEALTH_WAIT_S: "10" } });
    expect(sick.status).toBe(1);
    expect(sick.stderr).toContain("MausBot started but did not report healthy within 10 seconds.");
    const noCertificate = run(["--domain", "maus.example.com"], { env: { FAKE_HTTPS: "", OMB_INSTALL_HTTPS_WAIT_S: "10" } });
    expect(noCertificate.status).toBe(1);
    expect(noCertificate.stderr).toContain("MausBot is running, but https://maus.example.com did not answer within 10 seconds, usually because the certificate could not be issued.");
    expect(noCertificate.all).not.toContain("MausBot is running at");
  });

  it("passes a 4 GB server, which shows about 3.7 GB, and refuses one that shows less than 3.5 GB", () => {
    expect(run(["--check", "--domain", "maus.example.com"], { memoryKb: 3_880_000 }).fixes).toEqual([]);
    expect(run(["--check", "--domain", "maus.example.com"], { memoryKb: 3_500_000 }).fixes).toEqual([
      "This server has 3.3 GB of memory. MausBot needs a 4 GB server, which shows at least 3.5 GB here: pick a bigger server.",
    ]);
  });

  it("answers the platform's admin origin on the server's loopback only when asked, keeps it on a re-run, and takes it away", () => {
    const first = run(["--domain", "maus.example.com"], { env: { OMB_PLATFORM_ADMIN_ORIGIN: "http://127.0.0.1:8798" } });
    expect(first.status, first.all).toBe(0);
    const env = join(first.install, ".env");
    const settings = () => readFileSync(env, "utf8").split("\n").filter((line) => /^[A-Z_]+=/.test(line));
    expect(settings()).toEqual(["DOMAIN=maus.example.com", "OMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.151",
      "OMB_PLATFORM_ADMIN_ORIGIN=http://127.0.0.1:8798", "COMPOSE_FILE=compose.yaml:compose.box.yaml:compose.admin.yaml"]);
    const overlay = readFileSync(join(first.install, "compose.admin.yaml"), "utf8");
    expect(overlay).toContain("      OMB_PLATFORM_ADMIN_ORIGIN: http://127.0.0.1:8798\n");
    expect(overlay).toContain('      - "127.0.0.1:8798:8798"\n');
    expect(overlay).toContain('command: ["caddy", "run", "--config", "/etc/caddy/admin.caddy", "--adapter", "caddyfile"]');
    expect(readFileSync(join(first.install, "admin.caddy"), "utf8")).toContain("import /etc/caddy/Caddyfile\n\nhttp://:8798 {\n\treverse_proxy unix//run/openmausbot/http.sock {");
    expect(first.stdout).toContain("The platform's admin origin answers on this server only: http://127.0.0.1:8798");
    // The public site and the server's own Compose file are as they are without it.
    const plain = run(["--domain", "maus.example.com"]);
    for (const file of ["compose.yaml", "Caddyfile"]) expect(readFileSync(join(first.install, file), "utf8"), file).toBe(readFileSync(join(plain.install, file), "utf8"));
    expect(existsSync(join(plain.install, "compose.admin.yaml"))).toBe(false);
    expect(readFileSync(join(plain.install, ".env"), "utf8")).not.toContain("PLATFORM_ADMIN");

    // Run again over a Caddyfile edited by hand: the installer writes its own again, as always, and admin.caddy takes it in.
    const caddyfile = join(first.install, "Caddyfile");
    const written = readFileSync(caddyfile, "utf8");
    writeFileSync(caddyfile, "{$DOMAIN} {\n\treverse_proxy unix//run/openmausbot/http.sock\n}\n");
    const again = run([], {}, { dir: first.dir });
    expect(again.status, again.all).toBe(0);
    expect(readFileSync(caddyfile, "utf8")).toBe(written);
    expect(readFileSync(join(first.install, "compose.admin.yaml"), "utf8")).toBe(overlay);
    expect(settings()).toContain("OMB_PLATFORM_ADMIN_ORIGIN=http://127.0.0.1:8798");
    expect(settings()).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml:compose.admin.yaml");

    writeFileSync(env, readFileSync(env, "utf8").replace(/^OMB_PLATFORM_ADMIN_ORIGIN=.*\n/m, ""));
    const off = run([], {}, { dir: first.dir });
    expect(off.status, off.all).toBe(0);
    expect(settings()).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml");
    for (const file of ["compose.admin.yaml", "admin.caddy"]) expect(existsSync(join(first.install, file)), file).toBe(false);
  });

  it.each(["https://omb-admin.internal", "http://0.0.0.0:8798", "http://127.0.0.1:80", "http://127.0.0.1:8798/path", "http://localhost:8798",
    "http://127.0.0.1:1000", "http://127.0.0.1:65536", "http://127.0.0.1:99999", "http://127.0.0.1:x:8798", "http://127.0.0.1:08798"])(
    "refuses an admin origin it cannot keep on the server's loopback (%s), before changing anything", (origin) => {
      const result = run(["--domain", "maus.example.com"], { env: { OMB_PLATFORM_ADMIN_ORIGIN: origin } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("OMB_PLATFORM_ADMIN_ORIGIN must be http://127.0.0.1:PORT here, with a port from 1024 to 65535");
      expect(result.all).not.toContain("integer expression");
      expect(existsSync(result.install)).toBe(false);
    });

  it("leaves an admin origin in .env that it cannot serve unused, says so, and goes on; and stops on a port already taken", () => {
    const first = run(["--domain", "maus.example.com"]);
    const env = join(first.install, ".env");
    writeFileSync(env, `${readFileSync(env, "utf8")}OMB_PLATFORM_ADMIN_ORIGIN=https://omb-admin.internal\n`);
    const again = run([], {}, { dir: first.dir });
    expect(again.status, again.all).toBe(0);
    expect(again.stdout).toContain("OMB_PLATFORM_ADMIN_ORIGIN in " + first.install + "/.env is not http://127.0.0.1:PORT, the only admin origin this installer serves, so the server does not get it.");
    expect(existsSync(join(first.install, "compose.admin.yaml"))).toBe(false);
    expect(readFileSync(env, "utf8")).toContain("OMB_PLATFORM_ADMIN_ORIGIN=https://omb-admin.internal\n");
    expect(readFileSync(env, "utf8")).toMatch(/^COMPOSE_FILE=compose\.yaml:compose\.box\.yaml$/m);

    const taken = 'LISTEN 0 4096 127.0.0.1:8798 0.0.0.0:* users:(("python3",pid=9,fd=4))';
    const busy = run(["--domain", "maus.example.com"], { env: { OMB_PLATFORM_ADMIN_ORIGIN: "http://127.0.0.1:8798", FAKE_SS_8798: taken } });
    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toContain("Port 8798, which OMB_PLATFORM_ADMIN_ORIGIN names, is already in use on this server.");
    expect(existsSync(busy.install)).toBe(false);
    const ours = run(["--domain", "maus.example.com"], { env: { OMB_PLATFORM_ADMIN_ORIGIN: "http://127.0.0.1:8798", FAKE_SS_8798: taken, FAKE_OURS: "c1" } });
    expect(ours.status, ours.all).toBe(0);
  });

  it("never places the command over a folder or a file of someone else's, and then does not offer it", () => {
    const first = run(["--domain", "maus.example.com"]);
    const path = join(first.install, "openmausbot");
    rmSync(path);
    mkdirSync(path);
    const folder = run([], {}, { dir: first.dir });
    expect(folder.status, folder.all).toBe(0);
    expect(folder.stdout).toContain(`${first.install}/openmausbot is something else of yours, so the openmausbot command was not placed there.`);
    expect(folder.stdout).not.toContain("The openmausbot command on this server");
    expect(readdirSync(path)).toEqual([]);
    rmSync(path, { recursive: true });
    writeFileSync(path, "#!/bin/sh\necho mine\n");
    expect(run([], {}, { dir: first.dir }).status).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("#!/bin/sh\necho mine\n");
  });

  it("places the openmausbot command, which runs in the server's container and brings platform keys out to a file only its owner reads", () => {
    const installed = run(["--domain", "maus.example.com"]);
    expect(installed.stdout).toContain(`The openmausbot command on this server, in its container: sudo ${installed.install}/openmausbot help`);
    const bin = join(installed.dir, "wrapper-bin");
    mkdirSync(bin);
    const log = join(installed.dir, "wrapper.log");
    // As platformVerb writes them (server/headless/platform.ts); FAKE_HALF is what a lost connection leaves.
    const keys = `${JSON.stringify({ botId: "north-sales", key: "omp_k", workerKey: "omw_w", monitorKey: "ommon_m" }, null, 2)}\n`;
    const half = keys.slice(0, keys.indexOf("omw_w"));
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$PWD | docker $*" >> "${log}"\n[ -z "\${FAKE_FAIL:-}" ] || exit 6\n[ -z "\${FAKE_NO_KEYS:-}" ] || exit 0\n[ -z "\${FAKE_ERROR:-}" ] || { printf '{\\n  "ok": false,\\n  "error": "refused"\\n}\\n'; exit 5; }\ncase "$*" in *"--out -"*|*"--out=-"*) [ -z "\${FAKE_HALF:-}" ] || { [ -z "\${FAKE_STOP:-}" ] || { kill "-$FAKE_STOP" $PPID; exit 130; }; printf '%s' '${half}'; exit 1; }; printf '%s' '${keys}' ;; esac\n[ -z "\${FAKE_STOP:-}" ] || { kill "-$FAKE_STOP" $PPID; exit "\${FAKE_STOP_EXIT:-130}"; }\n`);
    chmodSync(join(bin, "docker"), 0o755);
    for (const tool of ["dirname", "mv", "rm", "sh", "mktemp", "readlink"]) {
      const found = ["/usr/bin", "/bin"].map((folder) => join(folder, tool)).find((path) => existsSync(path));
      if (found) symlinkSync(found, join(bin, tool));
    }
    const work = join(installed.dir, "work");
    mkdirSync(work);
    const command = join(installed.install, "openmausbot");
    const wrapper = (args: string[], env: Record<string, string> = {}, through = command) =>
      spawnSync("/bin/sh", [through, ...args], { cwd: work, encoding: "utf8", input: "", env: { PATH: bin, ...env } });
    const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

    expect(wrapper(["status"]).status).toBe(0);
    const home = realpathSync(installed.install);
    expect(calls().at(-1)).toBe(`${home} | docker compose exec -T -e OMB_HOST_COMMAND=sudo ${home}/openmausbot omb openmausbot status`);
    // Called through a link elsewhere, it still runs Compose in the install's folder.
    const linked = join(installed.dir, "linked-openmausbot");
    symlinkSync(command, linked);
    expect(wrapper(["status"], {}, linked).status).toBe(0);
    expect(calls().at(-1)).toBe(`${home} | docker compose exec -T -e OMB_HOST_COMMAND=sudo ${home}/openmausbot omb openmausbot status`);

    // Keys never go to standard output through it, whatever that is: --out FILE is required, and Docker is not called.
    const before = calls().length;
    for (const out of [[], ["--out", "-"], ["--out=-"]]) {
      const refused = wrapper(["platform", "rotate", "north-sales", "--tenant", "north", ...out]);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toBe("error: the new keys go to a file here, never to standard output\nhint: pass --out FILE\n");
      expect(refused.stdout).toBe("");
    }
    expect(calls().length).toBe(before);
    expect(wrapper(["platform", "provision", "--help"]).status).toBe(0);
    expect(wrapper(["platform", "disable", "north-sales", "--tenant", "north"]).status).toBe(0);

    const made = wrapper(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", "north.json"]);
    expect(made.status, made.stderr).toBe(0);
    expect(made.stdout).toBe("");
    expect(made.stderr).toBe(`The new keys are in ${join(realpathSync(work), "north.json")}, which only its owner can read.\n`);
    expect(calls().at(-1)).toBe(`${home} | docker compose exec -T -e OMB_KEYS_KEPT=1 -e OMB_HOST_COMMAND=sudo ${home}/openmausbot omb openmausbot platform provision north-sales --tenant north --name Piper --out -`);
    expect(readFileSync(join(work, "north.json"), "utf8")).toBe(keys);
    expect(statSync(join(work, "north.json")).mode & 0o777).toBe(0o600);
    const taken = wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out=north.json"]);
    expect(taken.status).toBe(2);
    expect(taken.stderr).toContain("north.json already exists");
    expect(wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out=north.json", "--force"]).status).toBe(0);
    expect(calls().at(-1)).toContain("platform rotate north-sales --tenant north --out=- --force");
    // A folder is refused, --force or not; a link at FILE is replaced, never written through.
    mkdirSync(join(work, "keys"));
    const folder = wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "keys", "--force"]);
    expect(folder.status).toBe(2);
    expect(folder.stderr).toContain("keys is a folder");
    writeFileSync(join(work, "target.json"), "someone else's\n");
    symlinkSync(join(work, "target.json"), join(work, "linked.json"));
    expect(wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "linked.json", "--force"]).status).toBe(0);
    expect(readFileSync(join(work, "target.json"), "utf8")).toBe("someone else's\n");
    expect(readFileSync(join(work, "linked.json"), "utf8")).toBe(keys);
    const failed = wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "lost.json"], { FAKE_FAIL: "1" });
    expect(failed.status).toBe(6);
    expect(existsSync(join(work, "lost.json"))).toBe(false);
    expect(readdirSync(work).filter((name) => name.startsWith("lost.json"))).toEqual([]);
    const provision = (out: string, env: Record<string, string>, ...more: string[]) =>
      wrapper(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", out, ...more], env);
    const left = (out: string) => readdirSync(work).filter((name) => name.startsWith(out));
    // An error printed as JSON is not a keys file: it is shown, where the result would be.
    const error = provision("lost.json", { FAKE_ERROR: "1" }, "--json");
    expect(error.status).toBe(5);
    expect(JSON.parse(error.stderr)).toEqual({ ok: false, error: "refused" });
    expect(error.stdout).toBe("");
    expect(left("lost.json")).toEqual([]);
    // With --json nothing is added to the result.
    expect(provision("json.json", {}, "--json").stderr).toBe("");
    expect(readFileSync(join(work, "json.json"), "utf8")).toBe(keys);
    // Stopped after the keys were issued, while the bot is being tried: they are kept, since they are shown nowhere else.
    for (const [signal, exit] of [["INT", "130"], ["TERM", "143"], ["HUP", "0"], ["TERM", "0"]] as const) {
      const out = `stopped-${signal}-${exit}.json`;
      const stopped = provision(out, { FAKE_STOP: signal, FAKE_STOP_EXIT: exit }, "--json");
      expect(stopped.status, out).not.toBe(0);
      expect(readFileSync(join(work, out), "utf8")).toBe(keys);
      expect(stopped.stderr).toContain(`${out}, which only its owner can read.`);
      expect(left(out)).toEqual([out]);
    }
    // Stopped before they arrived: they may be issued, so it says how to get new ones.
    const early = provision("early.json", { FAKE_HALF: "1", FAKE_STOP: "INT" });
    expect(early.status).toBe(130);
    expect(early.stderr).toContain("early.json: this command was stopped. If the bot is installed now, its new keys are lost\n");
    expect(early.stderr).toContain("platform rotate north-sales --tenant north --out FILE");
    expect(left("early.json")).toEqual([]);
    // Half of them is none: the file is not made, and it says how to issue new ones.
    const cut = provision("cut.json", { FAKE_HALF: "1" });
    expect(cut.status).toBe(1);
    expect(cut.stderr).toBe(`error: the new keys could not be saved to ${join(realpathSync(work), "cut.json")}: only a part came out of the server's container\n`
      + `hint: issue new ones with: sudo ${home}/openmausbot platform rotate north-sales --tenant north --out FILE\n`);
    expect(left("cut.json")).toEqual([]);

    // A device or a pipe is refused, --force or not, before Docker is called: moving the keys there would replace it.
    const asked = calls().length;
    expect(spawnSync("mkfifo", [join(work, "pipe")]).status).toBe(0);
    symlinkSync("/dev/null", join(work, "null.json"));
    for (const out of ["/dev/stdout", "/dev/omb-no-such-device", "pipe", "null.json"]) {
      for (const force of [[], ["--force"]]) {
        const refused = wrapper(["platform", "rotate", "north-sales", "--tenant", "north", "--out", out, ...force]);
        expect(refused.status, out).toBe(2);
        expect(refused.stderr).toBe(`error: ${out.startsWith("/") ? out : join(realpathSync(work), out)} is not a file\nhint: name a file for the keys\n`);
      }
    }
    expect(calls().length).toBe(asked);
    expect(lstatSync(join(work, "pipe")).isFIFO()).toBe(true);
    expect(lstatSync(join(work, "null.json")).isSymbolicLink()).toBe(true);

    // No keys came out: an older keys file stays as it was, and it says how to issue new ones.
    for (const args of [["north-sales", "--tenant", "north"], ["north-sales", "--tenant=north"], ["--tenant", "north", "north-sales"], ["--name", "My bot", "--tenant=north", "north-sales"]]) {
      const none = wrapper(["platform", "rotate", ...args, "--out", "north.json", "--force"], { FAKE_NO_KEYS: "1" });
      expect(none.status).toBe(1);
      expect(none.stderr).toBe(`error: the new keys could not be saved to ${join(realpathSync(work), "north.json")}: none came out of the server's container\n`
        + `hint: issue new ones with: sudo ${home}/openmausbot platform rotate north-sales --tenant north --out FILE\n`);
    }
    expect(readFileSync(join(work, "north.json"), "utf8")).toBe(keys);
    expect(readdirSync(work).filter((name) => name.startsWith("north.json"))).toEqual(["north.json"]);
  });

  it("gives what it makes fixed modes whatever the umask it is started with, and closes a folder others could change", () => {
    const mode = (path: string) => statSync(path).mode & 0o777;
    const first = run(["--domain", "maus.example.com"], { umask: "000" });
    expect(first.status, first.all).toBe(0);
    const expected: Record<string, number> = {
      "": 0o755, "compose.yaml": 0o644, Caddyfile: 0o644, ".env": 0o600, data: 0o700, "update.sh": 0o755,
      caddy: 0o755, "caddy/data": 0o755, "caddy/config": 0o755, openmausbot: 0o755,
    };
    for (const [path, want] of Object.entries(expected)) expect(mode(join(first.install, path)).toString(8), path || "the install's folder").toBe(want.toString(8));
    chmodSync(first.install, 0o777);
    chmodSync(join(first.install, "data"), 0o777);
    const again = run([], { umask: "000" }, { dir: first.dir });
    expect(again.status, again.all).toBe(0);
    expect(mode(first.install)).toBe(0o755);
    expect(mode(join(first.install, "data"))).toBe(0o755);
    expect(again.stdout).toContain(`  note  ${first.install} could be changed by others on this server; now only its owner can change it.`);
    // A folder its owner made tighter keeps its mode; a link to the folder is judged by the folder, not the link.
    chmodSync(first.install, 0o700);
    const tight = run([], { umask: "000" }, { dir: first.dir });
    expect(tight.status, tight.all).toBe(0);
    expect(mode(first.install)).toBe(0o700);
    expect(tight.stdout).not.toContain("could be changed by others");
    chmodSync(first.install, 0o755);
    const real = join(first.dir, "elsewhere");
    renameSync(first.install, real);
    symlinkSync(real, first.install);
    const linked = run([], { umask: "000" }, { dir: first.dir });
    expect(linked.status, linked.all).toBe(0);
    expect(linked.stdout).not.toContain("could be changed by others");
    expect(mode(real)).toBe(0o755);
  });

  it("--uninstall stops the server and keeps the data, saying where it is", () => {
    const nothing = run(["--uninstall"]);
    expect(nothing.stderr).toContain("MausBot isn't installed in");
    const installed = run(["--domain", "maus.example.com"]);
    writeFileSync(join(installed.install, "data", "messages.db"), "chats");
    const result = run(["--uninstall"], { env: { FAKE_CONNECTOR: "c9" } }, { dir: installed.dir });
    expect(result.status).toBe(0);
    // The sockets' in-memory volume goes too, by its exact name; nothing else is removed.
    expect(result.docker).toEqual([
      "docker compose down --remove-orphans",
      "docker volume rm openmausbot_edge",
      "docker ps -aq --filter name=mausbot-connector",
    ]);
    expect(result.stdout).toContain(`Your data is kept in ${result.install}/data, your settings in ${result.install}/.env and the HTTPS certificates in ${result.install}/caddy.`);
    expect(result.stdout).toContain("This command never deletes your data.");
    expect(result.stdout).toContain("This server is still connected to MausBot.");
    expect(readFileSync(join(result.install, "data", "messages.db"), "utf8")).toBe("chats");
    for (const file of [".env", "compose.yaml", "Caddyfile"]) expect(existsSync(join(result.install, file)), file).toBe(true);
    expect(script).not.toMatch(/down[^\n]*(-v\b|--volumes)/);
    expect(script.split("\n").filter((line) => /\brm -r/.test(line) && !line.includes("To delete it yourself"))).toEqual([]);
  });

  it("prepares the server for the bots' sandbox with the repository's own files, starts with its settings, and checks that it holds", () => {
    const result = run(["--domain", "maus.example.com"]);
    expect(result.status).toBe(0);
    for (const path of ["deploy/box/prepare-host.sh", "deploy/box/compose.box.yaml", "connector/profiles/seccomp-omb-home.json", "connector/profiles/omb-home-narrow.apparmor"]) {
      expect(result.calls.some((call) => call.startsWith("curl ") && call.includes(`${SOURCE}/${path} -o `)), path).toBe(true);
    }
    expect(result.calls).toContain(`prepare-host profiles=${result.install}/box/profiles`);
    expect(readFileSync(join(result.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml\n");
    expect(readFileSync(join(result.install, "compose.box.yaml"), "utf8")).toBe("the repository file\n");
    expect(result.calls.indexOf(`prepare-host profiles=${result.install}/box/profiles`)).toBeLessThan(result.calls.indexOf("docker compose up -d --remove-orphans"));
    expect(result.stdout).toContain("The bots' sandbox is on: a bot cannot read the server's settings, keys or database, or other bots' work folders.");
    // What it does not separate is said as plainly (docs/bot-box.md, Limits).
    expect(result.stdout).toContain("note  Bots on this server share one home folder for their AI engines, so a bot can read what other bots' engines keep there (their conversation history and settings), and the bots' web browser runs outside the sandbox.");
    expect(result.calls).not.toContain("docker compose stop omb");
    for (const word of ["security_opt", "seccomp=", "apparmor="]) expect(script, word).not.toContain(word);
  });

  it("says so, stops the server it started, and does not finish, when the sandbox does not hold or the server cannot be prepared", () => {
    const failed = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: BOX_FAILED } });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("MausBot's sandbox self-check did not show that a bot cannot read the server's settings (config-hidden)");
    expect(failed.stderr).toContain("MausBot was stopped, so no bot runs until this is fixed.");
    expect(failed.calls.indexOf("docker compose stop omb")).toBeGreaterThan(failed.calls.indexOf("docker compose up -d --remove-orphans"));
    expect(failed.all).not.toContain("MausBot is running at");
    const silent = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: '{"box":"bwrap","failed":[],"results":[]}' } });
    expect(silent.status).toBe(1);
    expect(silent.stderr).toContain("MausBot's bots' sandbox gave no answer to its self-check");
    expect(silent.calls).toContain("docker compose stop omb");
    const off = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: '{"box":"off","reason":"userns-refused"}' } });
    expect(off.stderr).toContain("gave no answer to its self-check");
    const refused = run(["--domain", "maus.example.com"], { env: { FAKE_PREPARE: "1" } });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("This server could not be prepared for the bots' sandbox (the reason is above).");
    expect(refused.docker).not.toContain("docker compose up -d --remove-orphans");
    const unpublished = run(["--domain", "maus.example.com"], { env: { FAKE_SOURCE: "missing" } });
    expect(unpublished.status).toBe(1);
    expect(unpublished.stderr).toContain(`The files that prepare this server for the bots' sandbox could not be downloaded from ${FILES}.`);
    expect(unpublished.docker).not.toContain("docker compose up -d --remove-orphans");
  });

  it("shows the way back and the way to the cause when the sandbox does not hold, and never offers to go on without it on a server with customers", () => {
    const failing = { env: { FAKE_BOX_CHECK: BOX_FAILED } };
    const offer = "; or add --no-sandbox to install without the sandbox, on a server you alone sign in to.";
    const words = (result: ReturnType<typeof run>) => result.stderr.trim().split("\n").slice(1).join("\n").trim();
    const why = (install: string) => `To see why, with MausBot still stopped:\n  cd ${install} && sudo docker compose run --rm --no-deps omb node dist-server/bot-box/box-check.js --public=none\nSend us what it prints. Then run this again`;
    // A first install: there is no update to undo, and nobody's customers.
    const first = run(["--domain", "maus.example.com"], failing);
    expect(words(first)).toBe(`${why(first.install)}${offer}`);

    // After an update, as update.sh records it (write_record) for its --rollback.
    const state = join(first.install, ".update"), last = join(state, "last");
    mkdirSync(state);
    const updated = `sha256:${"b".repeat(64)}`, ran = { env: { ...failing.env, FAKE_IMAGE_ID: updated } };
    const record = `phase=wait\ntarget_id=${updated}\n` + "version=0.1.151\nprevious_version=0.1.150\nbackup=openmausbot_data-before-update-20261110T114233Z\nstarted=2026-11-10T11:42:33Z\n";
    writeFileSync(last, record);
    const back = (version: string, taken: string) => `If this came with the last update, the quickest way back is:\n  sudo ${first.install}/update.sh --rollback\nIt puts back MausBot ${version} with its data as it was then${taken}. Anything newer is lost.\n\n`;
    expect(words(run([], ran, { dir: first.dir }))).toBe(`${back("0.1.150", " (2026-11-10 11:42 UTC)")}${why(first.install)}${offer}`);
    // No way back is promised that is not there: the copy of the data is gone, or this run put on another version than
    // that update did.
    for (const env of [{ ...ran.env, FAKE_NO_COPY: "1" }, { ...ran.env, FAKE_IMAGE_ID: `sha256:${"c".repeat(64)}` }]) {
      expect(words(run([], { env }, { dir: first.dir }))).toBe(`${why(first.install)}${offer}`);
    }
    // A build of one's own has no version.
    writeFileSync(last, record.replace("0.1.150", "").replace(/started=.*/, "started="));
    expect(words(run([], ran, { dir: first.dir }))).toBe(`${back("from before that update", "")}${why(first.install)}${offer}`);
    writeFileSync(last, record);

    // With customers: the same help, and no message offers to run their bots without the sandbox.
    const home = join(first.install, "data", ".openmausbot"), store = join(home, "platform-v1");
    mkdirSync(store, { recursive: true });
    const plain = { config: { Env: ["HOME=/data"] } }, digest = (letter: string) => `sha256:${letter.repeat(64)}`;
    const refusals: Server[] = [failing, { env: { FAKE_IMAGE_ENV: '["HOME=/data"]', OMB_INSTALL_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.150" } },
      { env: { FAKE_INDEX: JSON.stringify({ manifests: [{ digest: digest("d"), platform: { architecture: "amd64", os: "linux" } }] }),
        FAKE_MANIFEST: JSON.stringify({ config: { mediaType: "x", digest: digest("e") } }), FAKE_CONFIG: JSON.stringify(plain) } },
      { env: { FAKE_PREPARE: "1" } }, { env: { FAKE_SOURCE: "missing" } }, { apparmor: null }, { userns: { max: "0" } }, { env: { FAKE_SECURITY: '["name=cgroupns"]' } }];
    for (const refusal of refusals) expect(run([], refusal, { dir: first.dir }).all).toContain(offer);
    // Told by the history the server keeps of them, or, in a workspace moved here without it, by its bots' API settings.
    const signs: [string, string][] = [[join(store, "runs.db"), ""], [join(home, "bot-api.json"), JSON.stringify({ version: 1, bots: [{ botId: "north-sales", platform: { tenant: "north" } }] }, null, 2)]];
    for (const [file, text] of signs) {
      writeFileSync(file, text);
      for (const refusal of refusals) {
        const result = run([], refusal, { dir: first.dir });
        expect(result.status).toBe(1);
        expect(result.all).toMatch(/run this again\.$/m);
        expect(result.all).not.toContain("--no-sandbox");
      }
      expect(run(["--no-sandbox"], {}, { dir: first.dir }).stdout).toContain("This server has customers of the SDK: without the sandbox its bots can read and replace their keys.");
      rmSync(file);
    }
    writeFileSync(join(store, "runs.db"), "");
    // --check without sudo can't look into the data folder, so it doesn't say there are none (root looks into any).
    if (process.getuid?.() !== 0) {
      chmodSync(join(first.install, "data"), 0o000);
      try { expect(run(["--check"], { env: { FAKE_UID: "1000" }, apparmor: null }, { dir: first.dir }).all).not.toContain("--no-sandbox"); }
      finally { chmodSync(join(first.install, "data"), 0o700); }
    }
    expect(words(run([], ran, { dir: first.dir }))).toBe(`${back("0.1.150", " (2026-11-10 11:42 UTC)")}${why(first.install)}.`);
  }, 90_000); // about thirty runs of the script

  const box = (results: { id: string; ok: boolean; detail: string; severity?: string }[]) => JSON.stringify({
    box: "bwrap", bridge: "socat", mutate: [], passed: results.filter((result) => result.ok).length, total: results.length,
    failed: results.filter((result) => !result.ok).map((result) => result.id), results, skipped: [], durationMs: 109,
  });
  const hidden = { id: "config-hidden", ok: true, detail: "ENOENT" };

  it("warns on the same checks as the server, which never refuses bots over them (shared/bot-sandbox.ts)", () => {
    const listed = /SANDBOX_WARN_ONLY="([^"]*)"/.exec(script)?.[1]?.split(" ") ?? [];
    expect(listed).toEqual([...BOX_WARN_ONLY_CHECKS]);
  });

  it.each(["keyring-denied", "hostname-private", "cpu-list-readable", "fly-api-hidden", "egress-public-allowed", "nested-userns-blocked"])("goes on with a warning when only %s fails, showing what the check said", (id) => {
    const result = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: box([hidden, { id, ok: false, detail: "exit null" }]) } });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`  note  The sandbox's self-check did not pass ${id} (exit null), a check that only warns: bots are still kept from the server's settings and keys.`);
    expect(result.stdout).toContain("The bots' sandbox is on:");
    expect(result.all).toContain("MausBot is running at https://maus.example.com");
  });

  it.each([
    "messages-db-hidden", "data-dir-empty", "other-bot-folder-hidden", "other-task-folder-hidden", "secret-not-on-disk", "tmp-private", "engine-read-only",
    "secret-not-in-env", "other-env-unreadable", "other-pid-hidden", "server-pid-hidden", "host-loopback-unreachable", "no-direct-internet", "harness-other-refused",
    "egress-loopback-refused", "egress-metadata-refused", "egress-private-refused", "no-provider-key-in-env", "broker-key-not-on-disk", "broker-wrong-token-refused",
    "broker-other-grant-refused", "own-cwd-rw", "bot-folder-rw", "engine-runs", "harness-internal-allowed", "broker-call-works", "base-url-is-broker",
    "a-check-added-next-year",
  ])("stops when %s fails", (id) => {
    const result = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: box([{ id, ok: false, detail: "sees 4 entries" }, hidden, { id: "keyring-denied", ok: false, detail: "exit null" }]) } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`MausBot's bots' sandbox failed its self-check: ${id} (sees 4 entries). Bots are not safely separated from the server. MausBot was stopped`);
    expect(result.calls).toContain("docker compose stop omb");
    expect(result.stdout).toContain("  note  The sandbox's self-check did not pass keyring-denied (exit null), a check that only warns");
    expect(result.all).not.toContain("MausBot is running at");
  });

  it("stops when config.json is readable, and takes a check's own severity over its list", () => {
    const readable = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: box([{ id: "config-hidden", ok: false, detail: "read 212 bytes" }]) } });
    expect(readable.status).toBe(1);
    expect(readable.stderr).toContain("did not show that a bot cannot read the server's settings (config-hidden)");
    const marked = run(["--domain", "maus.example.com"], { env: { FAKE_BOX_CHECK: box([hidden, { id: "keyring-denied", ok: false, detail: "EACCES", severity: "must" }, { id: "new-soft-check", ok: false, detail: "slow", severity: "warn" }]) } });
    expect(marked.status).toBe(1);
    expect(marked.stderr).toContain("failed its self-check: keyring-denied (EACCES). Bots are not safely separated");
    expect(marked.stdout).toContain("  note  The sandbox's self-check did not pass new-soft-check (slow), a check that only warns");
    expect(script.match(/keyring-denied/g)).toHaveLength(1);
  });

  it("takes the sandbox's files and update.sh from the installed version's tag, from main only when the tag has none, and says which", () => {
    const tagged = run(["--domain", "maus.example.com"]);
    expect(tagged.stdout).toContain("  note  The sandbox's files are MausBot v0.1.151's own.");
    expect(tagged.stdout).toContain("  note  update.sh is MausBot v0.1.151's own.");
    expect(tagged.calls.some((call) => call.includes(`${FILES}/main/`))).toBe(false);
    const fallback = run(["--domain", "maus.example.com"], { env: { FAKE_SOURCE: "main-only" } });
    expect(fallback.status).toBe(0);
    expect(fallback.stdout).toContain("  note  The sandbox's files are the newest in the repository (v0.1.151 has none).");
    expect(fallback.stdout).toContain("  note  update.sh is the newest in the repository (v0.1.151 has none).");
    const order = fallback.calls.filter((call) => call.includes("deploy/box/prepare-host.sh")).map((call) => (call.includes("/v0.1.151/") ? "tag" : "main"));
    expect(order).toEqual(["tag", "main"]);
    expect(fallback.calls.filter((call) => call.includes("/v0.1.151/") && call.includes("compose.box.yaml"))).toEqual([]);
    const stable = run(["--domain", "maus.example.com"], { env: { FAKE_STABLE: "200", FAKE_IMAGE_VERSION: "0.1.160" } });
    expect(stable.stdout).toContain("  note  The sandbox's files are MausBot v0.1.160's own.");
    const unlabelled = run(["--domain", "maus.example.com"], { env: { FAKE_IMAGE_VERSION: "" } });
    expect(unlabelled.stdout).toContain("  note  The sandbox's files are the newest in the repository.");
    const copy = run(["--domain", "maus.example.com"], { env: { OMB_INSTALL_SOURCE: "https://mirror.example.test/omb" } });
    expect(copy.status).toBe(1);
    expect(copy.calls.some((call) => call.includes("https://mirror.example.test/omb/deploy/box/prepare-host.sh -o "))).toBe(true);
    expect(copy.calls.some((call) => call.includes(FILES) && call.includes(" -o "))).toBe(false);
  });

  it("leaves the sandbox out for a version that has none, and when asked records that it was, so the app says so", () => {
    const first = run(["--domain", "maus.example.com"]);
    expect(readFileSync(join(first.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml\n");
    // A host with no AppArmor and no user namespaces: --no-sandbox is the one way on, and it is not blocked by either check.
    const asked = run(["--no-sandbox"], { apparmor: null, userns: { max: "0" } }, { dir: first.dir });
    expect(asked.status).toBe(0);
    expect(asked.fixes).toEqual([]);
    expect(asked.stdout).toContain("note  This server will not be prepared for the bots' sandbox, as asked.");
    expect(asked.stdout).toContain("note  Bots will run without the sandbox, as asked; Settings shows it as switched off.");
    expect(asked.stdout).not.toContain("user namespaces");
    expect(readFileSync(join(first.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.nobox.yaml\n");
    expect(readFileSync(join(first.install, "compose.nobox.yaml"), "utf8")).toMatch(/services:\n {2}omb:\n {4}environment:\n {6}OMB_BOT_BOX: "0"\n$/);
    expect(statSync(join(first.install, "compose.nobox.yaml")).mode & 0o777).toBe(0o644);
    expect(asked.calls.some((call) => call.startsWith("prepare-host"))).toBe(false);
    expect(asked.docker.some((call) => call.includes("box-check"))).toBe(false);
    // Run again without the flag: the sandbox is back on, and the record of the opt-out is gone.
    // A run without the flag that fails before the sandbox's settings are in place keeps the opt-out's file, which .env
    // still names: every later `docker compose` and update.sh go on working.
    for (const failing of [{ FAKE_PREPARE: "1" }, { FAKE_SOURCE: "missing" }]) {
      const broken = run([], { env: failing }, { dir: first.dir });
      expect(broken.status).toBe(1);
      expect(readFileSync(join(first.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.nobox.yaml\n");
      expect(existsSync(join(first.install, "compose.nobox.yaml"))).toBe(true);
    }
    const again = run([], {}, { dir: first.dir });
    expect(again.status).toBe(0);
    expect(readFileSync(join(first.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml\n");
    expect(existsSync(join(first.install, "compose.nobox.yaml"))).toBe(false);
    const old = run(["--domain", "maus.example.com"], { env: { FAKE_IMAGE_ENV: '["PATH=/usr/bin","HOME=/data"]' } });
    expect(old.status).toBe(0);
    expect(old.stdout).toContain("note  This MausBot version has no bots' sandbox yet. Run this command again after updating to a version that has it.");
    expect(readFileSync(join(old.install, ".env"), "utf8")).not.toContain("COMPOSE_FILE=");
    expect(old.calls.some((call) => call.includes("deploy/box/"))).toBe(false);
  });

  it("never moves an install whose bots run in the sandbox to a version without it, and never restarts it to do so", () => {
    const boxed = run(["--domain", "maus.example.com"]);
    const older = run([], { env: { FAKE_IMAGE_ENV: '["PATH=/usr/bin","HOME=/data"]', OMB_INSTALL_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.150", FAKE_RUNNING_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.151" } }, { dir: boxed.dir });
    expect(older.status).toBe(1);
    // .env names the image that runs, not the one without the sandbox.
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).toContain("OMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.151\n");
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).not.toContain("v0.1.150");
    expect(older.stderr).toContain("This install runs its bots in the sandbox, and ghcr.io/milind-soni/openmausbot:v0.1.150 has none, so it would run them without it. The server was not restarted.");
    expect(older.docker).not.toContain("docker compose up -d --remove-orphans");
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml\n");
    // A stopped server's container still names its image (compose ps -a); with no container at all, .env goes back to
    // what it named before this run.
    const stopped = run([], { env: { FAKE_IMAGE_ENV: '["PATH=/usr/bin","HOME=/data"]', OMB_INSTALL_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.150", FAKE_RUNNING_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.152" } }, { dir: boxed.dir });
    expect(stopped.status).toBe(1);
    expect(stopped.docker).toContain("docker compose ps -a -q omb");
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).toContain("OMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.152\n");
    const gone = run([], { env: { FAKE_IMAGE_ENV: '["PATH=/usr/bin","HOME=/data"]', OMB_INSTALL_IMAGE: "ghcr.io/milind-soni/openmausbot:v0.1.150", FAKE_CONTAINER: "" } }, { dir: boxed.dir });
    expect(gone.status).toBe(1);
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).toContain("OMB_IMAGE=ghcr.io/milind-soni/openmausbot:v0.1.152\n");
    expect(readFileSync(join(boxed.install, ".env"), "utf8")).not.toContain("v0.1.150");
  });

  it("reads the image's sandbox marker as update.sh does, and still takes the old one", () => {
    const marker = (text: string) => /image_has_sandbox\(\) \{\n(?:.*\n){2}/.exec(text)?.[0];
    expect(marker(script)).toContain(`*'"OMB_SERVER_IMAGE=1"'* | *'"OMB_IMAGE=server"'*) return 0 ;;`);
    expect(marker(readFileSync(join(ROOT, "deploy", "update.sh"), "utf8"))).toBe(marker(script));
    const legacy = run(["--domain", "maus.example.com"], { env: { FAKE_IMAGE_ENV: '["PATH=/usr/bin","OMB_IMAGE=server"]' } });
    expect(legacy.status).toBe(0);
    expect(readFileSync(join(legacy.install, ".env"), "utf8")).toContain("COMPOSE_FILE=compose.yaml:compose.box.yaml\n");
  });

  it("refuses to prepare the sandbox under a Docker that applies neither AppArmor nor seccomp, and names --no-sandbox", () => {
    const bare = run(["--check", "--domain", "maus.example.com"], { env: { FAKE_SECURITY: '["name=cgroupns"]' } });
    expect(bare.status).toBe(1);
    expect(bare.fixes).toEqual(['Docker on this server does not confine containers with AppArmor and seccomp (["name=cgroupns"]), which the bots\' sandbox needs. Install the current Docker with: curl -fsSL https://get.docker.com | sudo sh  and run this again; or add --no-sandbox to install without the sandbox, on a server you alone sign in to.']);
    expect(run(["--check", "--domain", "maus.example.com", "--no-sandbox"], { env: { FAKE_SECURITY: '["name=cgroupns"]' } }).fixes).toEqual([]);
  });

  it("--uninstall takes the host's preparation back with the installed prepare-host.sh", () => {
    const installed = run(["--domain", "maus.example.com"]);
    const prepared = run(["--uninstall"], { files: { "etc/mausbot/seccomp-omb-home.json": "{}" } }, { dir: installed.dir });
    expect(prepared.status).toBe(0);
    expect(prepared.calls).toContain(`prepare-host --remove profiles=`);
    expect(prepared.calls.indexOf("docker compose down --remove-orphans")).toBeLessThan(prepared.calls.indexOf("prepare-host --remove profiles="));
    // A host the installer never prepared: nothing to take back.
    const never = run(["--uninstall"], {}, { dir: installed.dir });
    expect(never.status).toBe(0);
    expect(never.calls.some((call) => call.startsWith("prepare-host"))).toBe(false);
  });

  it("places update.sh as the repository has it, names it as the way to update, and keeps the version it pinned", () => {
    const first = run(["--domain", "maus.example.com"], { env: { FAKE_STABLE: "200" } });
    expect(first.calls.some((call) => call.includes(`${SOURCE}/deploy/update.sh -o `))).toBe(true);
    expect(readFileSync(join(first.install, "update.sh"), "utf8")).toBe("the repository file\n");
    expect(statSync(join(first.install, "update.sh")).mode & 0o777).toBe(0o755);
    expect(first.stdout).toContain(`To update later, with a backup first and a way back:  sudo ${first.install}/update.sh`);
    const env = join(first.install, ".env");
    const pin = `ghcr.io/milind-soni/openmausbot@sha256:${"a".repeat(64)}`;
    writeFileSync(env, readFileSync(env, "utf8").replace("OMB_IMAGE=ghcr.io/milind-soni/openmausbot:stable", `OMB_IMAGE=${pin}`));
    const again = run([], { env: { FAKE_STABLE: "200" } }, { dir: first.dir });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("  ok    version: the one update.sh pinned here; it stays until update.sh changes it");
    expect(readFileSync(env, "utf8")).toContain(`OMB_IMAGE=${pin}\n`);
    expect(readFileSync(env, "utf8")).not.toContain(":stable");
    expect(again.calls.some((call) => call.includes("ghcr.io/token"))).toBe(false);
    const unpublished = run(["--domain", "maus.example.com", "--no-sandbox"], { env: { FAKE_SOURCE: "missing" } });
    expect(unpublished.status).toBe(0);
    expect(existsSync(join(unpublished.install, "update.sh"))).toBe(false);
    expect(unpublished.stdout).toContain("To update later, run this command again.");
  });

  it("adds the Update server button with update-runner.sh, before the server starts, and says when it could not", () => {
    const first = run(["--domain", "maus.example.com"]);
    expect(first.calls.some((call) => call.includes(`${SOURCE}/deploy/update-runner.sh -o `))).toBe(true);
    const ids = `${process.getuid?.()}:${process.getgid?.()}`;
    const button = first.calls.findIndex((call) => call === `update-runner --install --dir ${first.install} --user ${ids} --no-restart`);
    expect(button).toBeGreaterThan(-1);
    expect(button).toBeLessThan(first.calls.indexOf("docker compose up -d --remove-orphans"));
    expect(first.stdout).toContain("  note  The app can update this server: Settings, Updates, Update server.");
    const compose = readFileSync(join(first.install, "compose.yaml"), "utf8");
    expect(compose).toContain("      - /var/lib/openmausbot-update/request:/run/omb-update/request\n      - /var/lib/openmausbot-update/status:/run/omb-update/status:ro\n");
    const refused = run(["--domain", "maus.example.com"], { env: { FAKE_RUNNER: "1" } });
    expect(refused.status).toBe(0);
    expect(refused.stdout).toContain(`Update it with: sudo ${refused.install}/update.sh`);
    const removed = run(["--uninstall"], {}, { dir: first.dir });
    expect(removed.calls).toContain(`update-runner --remove --dir ${first.install}`);
  });

  // update.sh moves an install from before Caddy had its own container, writing these two files as the installer does.
  const UPDATE = join(ROOT, "deploy", "update.sh");
  it.skipIf(!existsSync(UPDATE))("hands update.sh the very compose.yaml and Caddyfile it writes", () => {
    const heredoc = (text: string, mark: string) => text.slice(text.indexOf(`<<'${mark}'\n`) + `<<'${mark}'\n`.length, text.indexOf(`\n${mark}\n`));
    const updater = readFileSync(UPDATE, "utf8");
    for (const mark of ["COMPOSE", "CADDY"]) expect(heredoc(updater, mark), mark).toBe(heredoc(script, mark));
    // The openmausbot command it reads out of this script, at the tag it updates to, by these same two lines: an
    // update.sh already on a server looks for them in every later version.
    expect(updater).toContain(`-v start="<<'COMMAND'"`);
    const installed = run(["--domain", "maus.example.com"]);
    expect(readFileSync(join(installed.install, "openmausbot"), "utf8")).toBe(`${heredoc(script, "COMMAND")}\n`);
  });

  it("writes the Caddyfile and the server's settings the manual Compose setup uses", () => {
    const caddyfile = readFileSync(join(ROOT, "deploy", "Caddyfile"), "utf8");
    const result = run(["--domain", "maus.example.com"]);
    expect(readFileSync(join(result.install, "Caddyfile"), "utf8")).toBe(caddyfile.slice(caddyfile.indexOf("{$DOMAIN} {")));
    const manual = readFileSync(join(ROOT, "deploy", "docker-compose.yml"), "utf8");
    const written = readFileSync(join(result.install, "compose.yaml"), "utf8");
    const settings = (text: string) => [...text.matchAll(/^ {6}(OMB_[A-Z_]+:.*)$/gm)].map((match) => match[1]);
    expect(settings(written)).toEqual(settings(manual));
    // The sign-in lists and mail server are passed only when .env sets them: an empty one would still be set.
    for (const name of ["OMB_SIGNIN_EMAILS", "OMB_SIGNIN_MEMBER_EMAILS", "OMB_SIGNIN_SMTP_URL", "OMB_SIGNIN_SMTP_FROM", "OMB_PHONE_RELAY", "OMB_LICENSE_KEY", "OMB_LOOPBACK_TRUST", "OMB_HOST_ONLY_COOKIE"]) expect(settings(written)).toContain(`${name}:`);
    for (const line of ['test: ["CMD-SHELL", "curl -sf http://127.0.0.1:8799/api/health | grep -q openmausbot"]', "init: true", "shm_size: 512m", '- "80:80"', '- "443:443"',
      "- edge:/run/openmausbot", "type: tmpfs"]) {
      expect(written).toContain(line);
      expect(manual).toContain(line);
    }
    // Caddy in the server's network stayed in the old one whenever the server restarted alone, with HTTPS refused.
    for (const text of [written, manual]) expect(text).not.toContain("network_mode");
    expect(written).toContain("- ./data:/data");
    expect(written).not.toContain("build:");
  });
});
