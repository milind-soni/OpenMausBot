import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SETUP_DEFAULTS } from "../shared/server-setup.ts";
import {
  compareVersions, DEFAULT_INSTALL_FOLDER, DEFAULT_REMOTE_PORT, installScript, machineKey, NODE_PIN, nodePlatform, offeredHost, parseFacts, parseLine, parseSshG, preflightScript, preflightVerdict, redact, serviceLayout,
  shellQuote, sshConfigHosts, sshConfigIncludes, sshProblem, sshTarget, startScript, uninstallScript, userLaunchdPlist, userSystemdUnit, validFolder,
} from "./server-install-plan.mjs";

test("ssh config: Host names only, without patterns, comments or duplicates", () => {
  const text = [
    "# my machines",
    "Host mini mini.local",
    "  HostName 192.168.1.20",
    "Host *",
    "  ServerAliveInterval 30",
    "host=vps   # rented",
    "Host !bad *.corp gh?",
    "Match host foo",
    "Host mini \"quoted\"",
    "Host -oProxyCommand=evil",
  ].join("\n");
  assert.deepEqual(sshConfigHosts(text), ["mini", "mini.local", "vps", "quoted"]);
  assert.deepEqual(sshConfigIncludes("Include config.d/*\n  include ~/.ssh/extra /etc/ssh/more # x", "/h/.ssh"), ["/h/.ssh/config.d/*", "~/.ssh/extra", "/etc/ssh/more"]);
});

test("ssh -G: where a Host goes, and git hosts left out", () => {
  const resolved = parseSshG("user maus\nhostname 10.0.0.5\nport 2222\nidentityfile ~/.ssh/id_ed25519\n");
  assert.deepEqual(resolved, { hostname: "10.0.0.5", user: "maus", port: 2222 });
  assert.equal(offeredHost(resolved), true);
  assert.equal(offeredHost(parseSshG("hostname github.com\nport 22\n")), false);
  assert.equal(offeredHost(parseSshG("hostname ssh.github.com\n")), false);
  assert.equal(offeredHost(parseSshG("hostname notgithub.com\n")), true);
});

test("a target is a Host name or user@host, never something ssh reads as an option or a shell reads as code", () => {
  assert.deepEqual(sshTarget(" maus@192.168.1.20 "), { ok: true, target: "maus@192.168.1.20", host: "192.168.1.20" });
  assert.deepEqual(sshTarget("mini"), { ok: true, target: "mini", host: "mini" });
  assert.equal(sshTarget("root@fe80::1").ok, true);
  for (const bad of ["", "-oProxyCommand=touch /tmp/x", "a b", "me@$(id)", "host;rm", "me@-p", "@host", "me@", "x".repeat(200), "me@host:22", "`id`"]) {
    assert.equal(sshTarget(bad).ok, false, bad);
  }
  assert.equal(validFolder(".openmausbot-server"), true);
  assert.equal(validFolder("apps/maus"), true);
  for (const bad of ["../x", "/abs", "a/../b", "a b", "$HOME", "a;b", "", "./a"]) assert.equal(validFolder(bad), false, bad);
});

const posix = { skip: process.platform === "win32" ? "needs a POSIX sh" : false };

test("shellQuote survives a real shell", posix, () => {
  for (const value of ["plain", "it's", "$(id) `id` ${HOME}", "a\nb", "'\"'\"'", "\\"]) {
    assert.equal(execFileSync("sh", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" }), value);
  }
});

test("preflight facts and the verdict", () => {
  const facts = parseFacts("noise\n@@fact os=Linux\n@@fact arch=x86_64\n@@fact home=/home/maus\n@@fact libc=glibc\n@@fact disk_mb=40000\n@@fact fetch=curl\n@@fact sha=sha256sum\n@@fact tar=yes\n@@fact systemd_user=yes\n@@fact linger=no\n@@fact tailscale=yes\n@@done\n");
  assert.equal(nodePlatform(facts), "linux-x64");
  assert.deepEqual(preflightVerdict(facts), { ok: true, keep: "systemd", notes: ["linger", "tailscale"], platform: "linux-x64" });
  const mac = { os: "Darwin", arch: "arm64", home: "/Users/m", disk_mb: "90000", fetch: "curl", sha: "shasum", tar: "yes" };
  assert.deepEqual(preflightVerdict(mac), { ok: true, keep: "launchd", notes: [], platform: "darwin-arm64" });
  const blocker = (patch) => preflightVerdict({ ...facts, ...patch }).blocker;
  assert.equal(blocker({ os: "FreeBSD" }), "os");
  assert.equal(blocker({ os: "MINGW64_NT" }), "os");
  assert.equal(blocker({ arch: "armv7l" }), "arch");
  assert.equal(blocker({ libc: "musl" }), "musl");
  assert.equal(blocker({ disk_mb: "300" }), "disk");
  assert.equal(blocker({ fetch: "none" }), "fetch");
  assert.equal(blocker({ sha: "none" }), "tools");
  assert.equal(blocker({ systemd_user: "no" }), "systemd");
  assert.equal(blocker({ home: "/" }), "home");
  // An update needs less room: Node.js is already there.
  assert.equal(preflightVerdict({ ...facts, disk_mb: "700", installed: "0.1.190" }).ok, true);
});

test("the preflight runs in a plain shell and reads this machine", posix, () => {
  const home = mkdtempSync(join(tmpdir(), "omb-preflight-"));
  try {
    const out = execFileSync("sh", ["-s"], { input: preflightScript({ port: 64_999 }), env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
    const facts = parseFacts(out);
    assert.equal(facts.home, home);
    assert.equal(facts.installed, "none");
    assert.equal(facts.port, "none");
    assert.ok(Number(facts.disk_mb) > 0);
    assert.match(out, /@@done$/m);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall scripts take only validated values", () => {
  assert.throws(() => installScript({ version: "1.2.3; rm -rf ~", platform: "linux-x64" }), /version/);
  assert.throws(() => installScript({ version: "0.1.193", platform: "linux-armv7" }), /platform/);
  assert.throws(() => installScript({ version: "0.1.193", platform: "linux-x64", folder: "../etc" }), /install folder/);
  assert.throws(() => uninstallScript({ folder: "$(id)" }), /install folder/);
  assert.throws(() => preflightScript({ port: 80 }), /port/);
  const script = installScript({ version: "0.1.193", platform: "darwin-arm64", folder: "maus-srv" });
  assert.match(script, /ROOT="\$HOME"\/'maus-srv'/);
  assert.match(script, /6a9724d9b50a5f22b4816cded441b5a8d9ddae546191a5e5b7efa5a5e2ee26d5/);
  assert.match(uninstallScript({}), /rm -rf "\$ROOT\/app" "\$ROOT\/node"/);
  assert.doesNotMatch(uninstallScript({}), /rm -rf "\$ROOT"\n/);
  assert.match(uninstallScript({ removeData: true }), /rm -rf "\$ROOT"\n/);
});

test("service files quote paths with spaces, quotes, % and $, and refuse line breaks", () => {
  const layout = serviceLayout({ home: "/home/it's 100% $me", port: 8801 });
  const unit = userSystemdUnit(layout);
  assert.match(unit, /^ExecStart="\/home\/it's 100%% \$\$me\/\.openmausbot-server\/node\/24\.22\.0\/bin\/node" .* "serve" "--port" "8801" "--data-dir" /m);
  assert.match(unit, /^Environment="OMB_DATA_DIR=\/home\/it's 100%% \$\$me\/\.openmausbot-server\/data"$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /^Environment="OMB_INSTALLED_BY=desktop-ssh"$/m, "the server knows this app updates it");
  assert.doesNotMatch(unit, /^User=/m);
  const plist = userLaunchdPlist(serviceLayout({ home: "/Users/a&b <c>", port: 8799 }));
  assert.match(plist, /<string>\/Users\/a&amp;b &lt;c&gt;\/\.openmausbot-server\/data<\/string>/);
  assert.match(plist, /<string>com\.openmausbot\.server<\/string>/);
  assert.throws(() => serviceLayout({ home: "/home/a\nExecStartPre=/bin/evil", port: 8799 }) && userSystemdUnit(serviceLayout({ home: "/home/a\nx", port: 8799 })), /line break/);
});

test("the start script carries the service file in a here-document it can't break out of", () => {
  const layout = serviceLayout({ home: "/home/SERVICE_FILE_END", port: 8799 });
  const script = startScript({ keep: "systemd", layout, port: 8799 });
  assert.match(script, /<<'SERVICE_FILE_END'\n/);
  assert.equal(script.split("\n").filter((line) => line === "SERVICE_FILE_END").length, 1);
  assert.match(script, /fail rolledBack/);
  assert.match(startScript({ keep: "launchd", layout, port: 8799 }), /launchctl bootstrap "gui\/\$U"/);
  assert.throws(() => startScript({ keep: "cron", layout, port: 8799 }), /keep/);
});

test("script output lines, with codes and tokens taken out", () => {
  assert.deepEqual(parseLine("@@step package"), { kind: "step", step: "package" });
  assert.deepEqual(parseLine("@@fact port=8799"), { kind: "fact", key: "port", value: "8799" });
  assert.deepEqual(parseLine("@@done"), { kind: "done" });
  assert.deepEqual(parseLine("@@fail start pairing code ABCD-EFGH-JKLM token omb_sess_abcdefghijk"), { kind: "fail", code: "start", detail: "pairing code ····-····-···· token omb_…" });
  assert.equal(parseLine("npm WARN something"), null);
  assert.equal(redact("omb_pair_0123456789abcdef"), "omb_…");
});

test("ssh's words for a failed connection", () => {
  assert.equal(sshProblem("maus@10.0.0.5: Permission denied (publickey)."), "auth");
  assert.equal(sshProblem("ssh: Could not resolve hostname nope: nodename nor servname provided"), "resolve");
  assert.equal(sshProblem("ssh: connect to host 10.0.0.5 port 22: Connection refused"), "refused");
  assert.equal(sshProblem("ssh: connect to host 10.0.0.5 port 22: Operation timed out"), "unreachable");
  assert.equal(sshProblem("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed."), "hostKey");
  assert.equal(sshProblem("kex_exchange_identification: read: Connection reset by peer"), "unreachable");
  assert.equal(sshProblem("something new"), "other");
});

test("the renderer's Advanced defaults are the install's", () => {
  assert.deepEqual(SETUP_DEFAULTS, { folder: DEFAULT_INSTALL_FOLDER, port: DEFAULT_REMOTE_PORT });
});

/** A home with an install folder whose Node.js and npm are stand-ins: npm "installs" a version by writing its files
 * and leaves a cache where npm_config_cache points. */
function fakeInstallHome() {
  const home = mkdtempSync(join(tmpdir(), "omb-install-"));
  const root = join(home, DEFAULT_INSTALL_FOLDER);
  const bin = join(root, "node", NODE_PIN.version, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho 8799\n");
  writeFileSync(join(bin, "npm"), [
    "#!/bin/sh",
    "printf '%s\\n' \"${npm_config_cache:-unset}\" >>\"$HOME/npm-cache-seen\"",
    "case \"$1\" in",
    "  view) case \"$2\" in openmausbot@*) echo \"${2#openmausbot@}\";; *) echo 0.1.9;; esac;;",
    "  install) D=\"$3/node_modules/openmausbot\"; mkdir -p \"$D/dist-server\" \"$npm_config_cache\"; echo x >\"$D/dist-server/openmausbot.js\"; head -c 200000 /dev/zero >\"$npm_config_cache/blob\";;",
    "esac",
  ].join("\n") + "\n");
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "npm"), 0o755);
  const install = (version) => execFileSync("sh", ["-s"], { input: installScript({ version, platform: "linux-x64" }), env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
  return { home, root, install };
}

test("updates keep only the version running and the one before it, and the install's npm cache goes", posix, () => {
  const { home, root, install } = fakeInstallHome();
  try {
    // Left by an install from before old versions were removed, and a folder that isn't a version at all.
    for (const old of ["0.1.180", "0.1.181", "0.1.182.partial", "notes"]) mkdirSync(join(root, "app", old), { recursive: true });
    for (const version of ["0.1.190", "0.1.191", "0.1.192", "0.1.193"]) assert.match(install(version), /@@done$/m);
    assert.deepEqual(readdirSync(join(root, "app")).sort(), ["0.1.192", "0.1.193", "notes"]);
    assert.equal(readlinkSync(join(root, "current")), "app/0.1.193");
    assert.equal(readlinkSync(join(root, "previous")), "app/0.1.192");
    assert.equal(existsSync(join(root, "npm-cache")), false, "the cache the install used is gone");
    assert.deepEqual([...new Set(readFileSync(join(home, "npm-cache-seen"), "utf8").trim().split("\n"))], [join(root, "npm-cache")], "never the person's own ~/.npm");
    // Again on the same version: nothing it needs goes.
    install("0.1.193");
    assert.deepEqual(readdirSync(join(root, "app")).sort(), ["0.1.192", "0.1.193", "notes"]);
    // A version that previous points at stays even when current moved back to it (a rollback).
    rmSync(join(root, "current"));
    symlinkSync("app/0.1.192", join(root, "current"));
    install("0.1.194");
    assert.deepEqual(readdirSync(join(root, "app")).sort(), ["0.1.192", "0.1.194", "notes"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the preflight counts old versions as room the install frees, never the ones in use", posix, () => {
  const { home, root } = fakeInstallHome();
  try {
    for (const version of ["0.1.180", "0.1.181", "0.1.192", "0.1.193"]) {
      mkdirSync(join(root, "app", version), { recursive: true });
      writeFileSync(join(root, "app", version, "blob"), Buffer.alloc(3 * 1024 * 1024, 1));
    }
    symlinkSync("app/0.1.193", join(root, "current"));
    symlinkSync("app/0.1.192", join(root, "previous"));
    const facts = parseFacts(execFileSync("sh", ["-s"], { input: preflightScript({ port: 64_999 }), env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" }));
    assert.ok(Number(facts.reclaim_mb) >= 5 && Number(facts.reclaim_mb) < 9, `two old versions, about 6 MB: ${facts.reclaim_mb}`);
    assert.equal(facts.installed, "none");
    assert.equal(facts.exec, "yes");
    assert.equal(existsSync(join(root, ".exec-check")), false, "the check leaves nothing behind");
    assert.deepEqual(readdirSync(join(root, "app")).sort(), ["0.1.180", "0.1.181", "0.1.192", "0.1.193"], "the preflight removes nothing");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the verdict: room old versions take counts as free, and a home that can't run programs is refused", () => {
  const facts = { os: "Linux", arch: "x86_64", home: "/home/maus", libc: "glibc", fetch: "curl", sha: "sha256sum", tar: "yes", systemd_user: "yes", linger: "yes", installed: "0.1.190" };
  assert.equal(preflightVerdict({ ...facts, disk_mb: "300" }).blocker, "disk");
  assert.equal(preflightVerdict({ ...facts, disk_mb: "300", reclaim_mb: "400" }).ok, true);
  assert.equal(preflightVerdict({ ...facts, disk_mb: "300", reclaim_mb: "junk" }).blocker, "disk");
  assert.equal(preflightVerdict({ ...facts, disk_mb: "9000", exec: "no" }).blocker, "noexec");
  assert.equal(preflightVerdict({ ...facts, disk_mb: "9000", exec: "unknown" }).ok, true, "only a failed run refuses");
});

test("downloads give up on a stalled connection and try again, with the download failure as before", () => {
  const script = installScript({ version: "0.1.193", platform: "linux-x64" });
  assert.match(script, /curl -fsSL --connect-timeout 20 --speed-limit 51200 --speed-time 30 --max-time 900 --retry 3 /);
  assert.match(script, /wget -q -T 30 -t 4 /);
  assert.match(script, /\|\| fail download /);
});

test("semver order", () => {
  assert.equal(compareVersions("0.1.100", "0.1.99"), 1);
  assert.equal(compareVersions("0.1.193", "0.1.193"), 0);
  assert.equal(compareVersions("0.1.9", "0.2.0"), -1);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-alpha.10", "1.0.0-alpha.2"), 1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareVersions("1.0.0+build", "1.0.0"), 0);
  for (const bad of ["", "none", "1.2", "v1.2.3", undefined]) assert.equal(compareVersions(bad, "1.2.3"), null, String(bad));
});

test("a machine is known by its id or host key and the user, never by the name that reached it", () => {
  const facts = { machine_id: "4c4c4544004d3510804bb4c04f4e3732", host_key: "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl", user: "maus" };
  const key = machineKey(facts);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(machineKey({ ...facts }), key);
  assert.notEqual(machineKey({ ...facts, user: "other" }), key, "another user there is another install");
  assert.notEqual(machineKey({ ...facts, hostname: "clone-2" }), machineKey({ ...facts, hostname: "clone-1" }), "clones of one image that kept its id and keys stay apart");
  assert.equal(machineKey({ ...facts, hostname: "Box" }), machineKey({ ...facts, hostname: "box" }));
  assert.match(machineKey({ ...facts, machine_id: "" }), /^[0-9a-f]{32}$/, "the host key alone will do");
  assert.equal(machineKey({ user: "maus", machine_id: "", host_key: "" }), null);
  assert.equal(machineKey({ ...facts, user: "" }), null);
  assert.equal(machineKey({ user: "maus", machine_id: "$(id)", host_key: "a b" }), null);
});

test("ssh's own words when the far end hangs up", () => {
  assert.equal(sshProblem("Connection to 203.0.113.7 closed by remote host."), "unreachable");
});
