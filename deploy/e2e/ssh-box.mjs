// A throwaway Ubuntu 24.04 machine with systemd and sshd in Docker, reachable as the ssh Host `e2e-box` through
// <home>/.ssh/config with a key made here. Only the e2e scripts beside it use it.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const IMAGE = "omb-ssh-install-e2e:1";
const DOCKERFILE = `FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session openssh-server curl ca-certificates \\
 && rm -rf /var/lib/apt/lists/* && useradd --create-home --shell /bin/bash maus && install -d -m 700 -o maus -g maus /home/maus/.ssh \\
 && systemctl enable ssh && sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the machine and writes `home`/.ssh (a key, known_hosts, and a config with `e2e-box` and a git host). */
export async function startBox(home, name = `omb-ssh-install-e2e-${process.pid}`) {
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: DOCKERFILE, stdio: ["pipe", "ignore", "inherit"] });
  docker("run", "-d", "--name", name, "--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "-p", "127.0.0.1::22", IMAGE);
  const stop = () => { try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch {} };
  try {
    const sshPort = Number(docker("port", name, "22/tcp").trim().split(":").pop());
    mkdirSync(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    const key = join(home, ".ssh", "e2e_key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "omb-e2e", "-f", key]);
    docker("cp", `${key}.pub`, `${name}:/home/maus/.ssh/authorized_keys`);
    docker("exec", name, "sh", "-c", "chown maus:maus /home/maus/.ssh/authorized_keys && chmod 600 /home/maus/.ssh/authorized_keys");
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
    for (let i = 0; i < 30 && !/running|degraded/.test(docker("exec", name, "sh", "-c", "systemctl is-system-running || true")); i++) await sleep(1000);
    return { name, docker, stop, asMaus: (command) => docker("exec", "-u", "maus", name, "sh", "-c", `XDG_RUNTIME_DIR=/run/user/$(id -u) ${command}`) };
  } catch (error) { stop(); throw error; }
}
