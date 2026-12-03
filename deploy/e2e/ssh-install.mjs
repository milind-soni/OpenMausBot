#!/usr/bin/env node
// The desktop's "Add a server" install, end to end, against a throwaway Linux container running sshd and systemd:
// the real ssh client, install, service, tunnel and pairing code, with a key made here under a throwaway HOME.
// Needs Docker and the internet (nodejs.org, npmjs.com). Removes its container and folder when done.
//
//   OMB_SSH_INSTALL_E2E=1 node deploy/e2e/ssh-install.mjs [version] [an older version to update from]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServerInstall } from "../../electron/server-install.mjs";
import { freeLoopbackPort } from "../../electron/server-install-main.mjs";
import { createSshClient } from "../../electron/ssh-client.mjs";
import { createSshTunnels } from "../../electron/ssh-tunnels.mjs";

if (process.env.OMB_SSH_INSTALL_E2E !== "1") {
  console.log("Set OMB_SSH_INSTALL_E2E=1 to run this against a throwaway Docker container.");
  process.exit(0);
}
const version = process.argv[2] ?? JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const from = process.argv[3] ?? null;
const IMAGE = "omb-ssh-install-e2e:1";
const NAME = `omb-ssh-install-e2e-${process.pid}`;
const DOCKERFILE = `FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session openssh-server curl ca-certificates \\
 && rm -rf /var/lib/apt/lists/* && useradd --create-home --shell /bin/bash maus && install -d -m 700 -o maus -g maus /home/maus/.ssh \\
 && systemctl enable ssh && sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const home = mkdtempSync(join(tmpdir(), "omb-ssh-e2e-"));
let tunnels = null;

try {
  execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: DOCKERFILE, stdio: ["pipe", "ignore", "inherit"] });
  docker("run", "-d", "--name", NAME, "--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "-p", "127.0.0.1::22", IMAGE);
  const sshPort = Number(docker("port", NAME, "22/tcp").trim().split(":").pop());
  mkdirSync(join(home, ".ssh"), { mode: 0o700 });
  const key = join(home, ".ssh", "e2e_key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "omb-e2e", "-f", key]);
  docker("cp", `${key}.pub`, `${NAME}:/home/maus/.ssh/authorized_keys`);
  docker("exec", NAME, "sh", "-c", "chown maus:maus /home/maus/.ssh/authorized_keys && chmod 600 /home/maus/.ssh/authorized_keys");
  writeFileSync(join(home, ".ssh", "config"), [
    "Host e2e-box",
    "  HostName 127.0.0.1",
    `  Port ${sshPort}`,
    "  User maus",
    `  IdentityFile ${key}`,
    "  IdentitiesOnly yes",
    "  IdentityAgent none",
    `  UserKnownHostsFile ${join(home, ".ssh", "known_hosts")}`,
    "Host github",
    "  HostName github.com",
    "",
  ].join("\n"));
  for (let i = 0; i < 30 && !/running|degraded/.test(docker("exec", NAME, "sh", "-c", "systemctl is-system-running || true")); i++) await sleep(1000);

  const client = createSshClient({ dir: join(home, "app-data", "ssh-servers"), home });
  const hosts = await client.hosts();
  assert.deepEqual(hosts.map((host) => host.name), ["e2e-box"], "the git host is left out");
  const saved = [];
  const net = { calls: [] };
  tunnels = createSshTunnels({ client, log: (line) => console.log(line) });
  const installer = (at) => createServerInstall({
    client, tunnels, version: at, deviceLabel: "e2e laptop", freePort: () => freeLoopbackPort(), newId: () => "e2e-id",
    environments: () => saved, save: (entry) => { saved.splice(0, saved.length, entry); return entry.id; },
    fetch, sessionFetch: async (url, init) => { const response = await fetch(url, init); net.calls.push(response.headers.get("set-cookie") ?? ""); return response; },
    onChange: (view) => console.log(`  ${view.status} ${Object.entries(view.steps).map(([step, state]) => `${step}:${state}`).join(" ")}${view.detail ? ` (${view.detail})` : ""}`),
  });
  let install = installer(from ?? version);
  const run = async (input) => {
    install.start(input);
    const started = Date.now();
    while (install.view().status === "running") { assert.ok(Date.now() - started < 600_000, "install took over ten minutes"); await sleep(500); }
    return install.view();
  };

  console.log(`1. first install of ${from ?? version}`);
  let started = Date.now();
  let view = await run({ target: "e2e-box", name: "E2E box" });
  assert.equal(view.status, "done", JSON.stringify(view.failure));
  console.log(`   done in ${Math.round((Date.now() - started) / 1000)} s: ${JSON.stringify(view.result)} notes=${view.notes}`);
  assert.equal(saved[0].ssh.target, "e2e-box");
  assert.match(net.calls[0], /^omb_session_\d+_[0-9a-f]+=omb_sess_/, "paired with a session cookie");
  const origin = saved[0].origin;
  const health = await (await fetch(`${origin}/api/health`)).json();
  assert.equal(health.app, "openmausbot");
  assert.equal(docker("exec", "-u", "maus", NAME, "sh", "-c", "XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-enabled openmausbot-server").trim(), "enabled");

  if (from) {
    console.log(`1b. update from ${from} to ${version}`);
    install = installer(version);
    view = await run({ target: "e2e-box" });
    assert.equal(view.status, "done", JSON.stringify(view.failure));
    assert.equal((await (await fetch(`${origin}/api/health`)).json()).version, version);
    assert.equal(docker("exec", "-u", "maus", NAME, "readlink", "/home/maus/.openmausbot-server/previous").trim(), `app/${from}`);
  }

  console.log("2. again: repairs in place, same entry and port");
  started = Date.now();
  view = await run({ target: "e2e-box" });
  assert.equal(view.status, "done", JSON.stringify(view.failure));
  assert.equal(saved[0].origin, origin);
  console.log(`   done in ${Math.round((Date.now() - started) / 1000)} s`);

  console.log("2b. an update whose new version doesn't start goes back to the one before");
  docker("exec", "-u", "maus", NAME, "sh", "-c", "d=~/.openmausbot-server/app/9.9.9/node_modules/openmausbot/dist-server && mkdir -p $d && echo 'process.exit(3)' > $d/openmausbot.js");
  const broken = createServerInstall({
    client, tunnels, version: "9.9.9", deviceLabel: "e2e laptop", freePort: () => freeLoopbackPort(), newId: () => "e2e-id",
    environments: () => saved, save: (entry) => entry.id, fetch, sessionFetch: fetch,
  });
  broken.start({ target: "e2e-box" });
  while (broken.view().status === "running") await sleep(500);
  assert.deepEqual([broken.view().failure?.step, broken.view().failure?.code], ["start", "rolledBack"]);
  assert.equal(docker("exec", "-u", "maus", NAME, "readlink", "/home/maus/.openmausbot-server/current").trim(), `app/${version}`);
  assert.equal((await (await fetch(`${origin}/api/health`)).json()).version, version);

  console.log("3. the service restarts there: the tunnel keeps answering");
  docker("exec", "-u", "maus", NAME, "sh", "-c", "XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart openmausbot-server");
  tunnels.sync(saved.map((entry) => ({ id: entry.id, ssh: entry.ssh })));
  for (let i = 0; i < 60 && tunnels.view()["e2e-id"]?.state !== "up"; i++) await sleep(1000);
  assert.equal(tunnels.view()["e2e-id"]?.state, "up");

  console.log("4. the ssh connection is cut: the tunnel drops and comes back by itself");
  docker("exec", NAME, "sh", "-c", "pkill -f '^sshd: maus' || true");
  for (let i = 0; i < 10 && tunnels.view()["e2e-id"]?.state === "up"; i++) await sleep(500);
  for (let i = 0; i < 90 && tunnels.view()["e2e-id"]?.state !== "up"; i++) await sleep(1000);
  assert.equal(tunnels.view()["e2e-id"]?.state, "up");

  console.log("4b. an app version npm doesn't have yet installs the newest one there");
  install = installer("0.1.999");
  view = await run({ target: "e2e-box" });
  assert.equal(view.status, "done", JSON.stringify(view.failure));
  const newest = execFileSync("npm", ["view", "openmausbot", "version"], { encoding: "utf8" }).trim();
  assert.equal(docker("exec", "-u", "maus", NAME, "readlink", "/home/maus/.openmausbot-server/current").trim(), `app/${newest}`);

  console.log("5. uninstall keeps the data");
  const removed = await install.uninstall("e2e-id");
  assert.deepEqual(removed, { ok: true });
  const left = docker("exec", "-u", "maus", NAME, "sh", "-c", "ls -A ~/.openmausbot-server; ls ~/.config/systemd/user/ 2>/dev/null || true").trim().split("\n");
  assert.deepEqual(left.filter((line) => line && line !== "default.target.wants"), ["data", "logs"]);
  console.log("ssh install e2e: passed");
} finally {
  tunnels?.stopAll();
  try { execFileSync("docker", ["rm", "-f", NAME], { stdio: "ignore" }); } catch {}
  rmSync(home, { recursive: true, force: true });
}
