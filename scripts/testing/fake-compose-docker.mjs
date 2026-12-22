#!/usr/bin/env node
// A stand-in for the `docker` CLI that deploy/update.sh drives: one Compose project (omb and caddy) whose state is a
// JSON file, and whose volumes are real folders, so a copy or a restore moves real files. FAKE_DOCKER_DIR holds it all.
//
// It runs one call per process (the `docker` on PATH execs it), or, with FAKE_DOCKER_SERVE=1, stays up and answers each
// call a small bash client sends it over loopback TCP (see `client` below): a test that runs update.sh many times then
// starts no Node process per call, which was most of its time.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

class Exit {
  constructor(code) { this.code = code; }
}

/** One `docker` call: `argv` as the CLI got it, from `cwd`, with `env`'s FAKE_DOCKER_DIR and OMB_IMAGE. `readStdin`
 * takes whatever waits on the call's standard input. Answers what it wrote and its exit code. */
export function dockerCall({ argv, cwd, env, readStdin }) {
const stdout = [], stderr = [];
const dir = env.FAKE_DOCKER_DIR;
const stateFile = join(dir, "state.json");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 1));
const args = argv;
const line = args.join(" ");
appendFileSync(join(dir, "calls.log"), `${line}\n`);

const out = (text) => void stdout.push(`${text}\n`);
const fail = (text, code = 1) => {
  stderr.push(`${text}\n`);
  save();
  throw new Exit(code);
};
const volume = (name) => join(dir, "volumes", name.replaceAll("/", "_"));
/** An image by any name it has: its id, a tag, or a digest reference. */
const image = (ref) => state.images.find((candidate) => candidate.local && (candidate.id === ref || candidate.refs.includes(ref)));
const envFile = () => (existsSync(join(cwd, ".env")) ? readFileSync(join(cwd, ".env"), "utf8") : "");
const pinned = () => env.OMB_IMAGE ?? /^OMB_IMAGE=(.*)$/m.exec(envFile())?.[1] ?? null;
const composeImage = () => (state.composeReadsPin && pinned()) || state.defaultImage;

/** `{step: "compose up", signal: "SIGKILL"}`: the update script is signalled as this call starts, once. `match`, a
 * regular expression, instead picks the call by any part of it. */
const trip = state.signalOn;
if (trip && (trip.match ? new RegExp(trip.match).test(line) : line.startsWith(trip.step))) {
  delete state.signalOn;
  save();
  process.kill(Number(readFileSync(join(cwd, ".update", "lock", "pid"), "utf8")), trip.signal);
  if (trip.signal === "SIGKILL") return { code: 137, stdout: "", stderr: "" };
}

function composeUp() {
  const wanted = image(composeImage());
  if (!wanted) fail(`pull access denied for ${composeImage()}`);
  if (state.failUp === wanted.id) fail("Error response from daemon: driver failed programming external connectivity");
  // `repairable`: it crashes until its doctor has repaired the data (`doctor --data --fix`, below).
  const crashes = wanted.behaviour === "crashes" || (wanted.behaviour === "repairable" && !state.repaired);
  state.containers.omb = { id: `omb-${++state.serial}`, image: wanted.id, status: crashes ? "restarting" : "running", restarts: crashes ? 5 : 0, started: `start-${state.serial}` };
  // `exits`: it stops as it starts, and Podman removes the container (--rm): it is listed once, then gone before anyone
  // inspects it. Its unit's log keeps its last words.
  if (wanted.behaviour === "exits") Object.assign(state.containers.omb, { status: "exited", vanishes: true });
  // `uninspectable`: listed, but its state never reads; `inspect-fails-once`: its first read answers nothing;
  // `replaced`: a new container (another id) at every read, each one answering.
  if (wanted.behaviour === "uninspectable") state.containers.omb.inspectFails = 1e9; // (JSON has no Infinity)
  if (wanted.behaviour === "inspect-fails-once") state.containers.omb.inspectFails = 1;
  if (wanted.behaviour === "replaced") state.containers.omb.replaced = true;
  state.lastImage = wanted.id;
  state.containers.caddy = { id: `caddy-${state.serial}`, status: wanted.behaviour === "no-caddy" ? "exited" : "running" };
  // A server that starts writes to its data, as a new version's migrations do.
  if (!crashes) appendFileSync(join(volume(state.dataVolume), "started-by.txt"), `${wanted.version}\n`);
}

function compose(rest) {
  const [verb, ...more] = rest;
  const omb = state.containers.omb;
  if (verb === "version") return out("Docker Compose version v2.40.0");
  if (verb === "config") return out(`services:\n  omb:\n    image: ${composeImage()}`);
  if (verb === "ps" && more.includes("-aq")) {
    if (omb?.vanishes) delete state.containers.omb;
    if (omb?.replaced) omb.id = `omb-${++state.serial}`;
    return omb ? out(omb.id) : undefined;
  }
  if (verb === "ps") return Object.entries(state.containers).filter(([, container]) => container?.status === "running").forEach(([name]) => out(name));
  if (verb === "stop") {
    if (state.failStop) fail("Error response from daemon: cannot stop container: permission denied");
    for (const container of Object.values(state.containers)) if (container) Object.assign(container, { status: "exited" });
    return;
  }
  if (verb === "up") return composeUp();
  if (verb === "logs") return out(image(omb?.image ?? state.lastImage)?.lastWords ?? "");
  // `run --no-deps … caddy caddy validate`: the mounted file is refused as Caddy refuses a matcher defined twice.
  if (verb === "run" && more.includes("validate")) {
    if (!more.includes("--no-deps")) fail("fake docker: Caddy's check would start the server with it", 64);
    const text = readFileSync(more[more.indexOf("-v") + 1].split(":")[0], "utf8");
    if ((text.match(/^\s*@platform_admin\s/gm) ?? []).length > 1) fail("Error: adapting config using caddyfile: matcher is defined more than once: @platform_admin");
    return out("Valid configuration");
  }
  if (more.includes("doctor") && more.includes("--fix")) return doctor(verb, omb);
  if (verb === "exec") {
    // As the real one does: `docker compose exec` forwards its standard input to the container, so it takes whatever is
    // waiting there, an answer meant for update.sh's question included.
    readStdin();
    const serving = image(omb?.image);
    if (omb?.status !== "running" || !serving) fail("service omb is not running");
    // `doctor: false`: a hardened version, where doctor without a session is refused whatever its engines.
    if (more.includes("openmausbot")) return serving.engine && serving.doctor !== false ? out("ready") : fail("no engine is available", 5);
    if (serving.behaviour === "silent") fail("", 7);
    // A version with the count (`counts`) answers how many engines can start a bot; an older one has no such route.
    if (line.includes("/api/health/engines")) return serving.counts ? out(JSON.stringify({ app: "openmausbot", engines: serving.engine ? 1 : 0 })) : fail("", 22);
    if (line.includes("/api/health")) return out('{"app":"openmausbot"}');
    if (line.includes("/environment")) return out(JSON.stringify({ environmentId: "e", version: serving.serves ?? serving.version }));
  }
  fail(`fake docker: unknown compose command: ${line}`, 64);
}

/** `openmausbot doctor --data --fix --json`, run by `compose exec` in the running server or by `compose run` with it
 * stopped. `doctor`: what the image's doctor finds, "repairs" (and then the next start works) or "nothing"; an image
 * without one answers as a version before the doctor: a usage error. */
function doctor(verb, omb) {
  const serving = image(verb === "exec" ? omb?.image : composeImage());
  if (verb === "exec" && omb?.status !== "running") fail("service omb is not running");
  if (verb === "run" && omb?.status === "running") fail("fake docker: the doctor's one-off container beside a running server", 64);
  state.doctorRuns = [...(state.doctorRuns ?? []), verb];
  if (serving?.doctor === "repairs") {
    state.repaired = true;
    return out(JSON.stringify({ ok: true, counts: { checked: 9, problems: 0, fixed: 2, blocking: 0 } }, null, 2));
  }
  if (serving?.doctor === "nothing") {
    out(JSON.stringify({ ok: false, counts: { checked: 9, problems: 1, fixed: 0, blocking: 0 } }, null, 2));
    save();
    throw new Exit(8);
  }
  fail("openmausbot doctor: unknown option '--data'", 2);
}

function inspect(format, target) {
  const omb = state.containers.omb;
  if (!omb || omb.id !== target) fail(`No such object: ${target}`);
  if (format === "{{.Image}}") return out(omb.image);
  if (format === "{{.State.Running}}") return out(String(omb.status === "running"));
  if (format === "{{.State.Status}} {{.RestartCount}} {{.Image}}") {
    if (omb.inspectFails > 0) {
      omb.inspectFails -= 1;
      fail(`Error: No such object: ${target}`);
    }
    return out(`${omb.status} ${omb.restarts} ${omb.image}`);
  }
  // Where /data is on the host: the volume's folder here (update-runner.sh reads its owner).
  if (format.includes(".Mounts") && !format.includes(".Name")) return out(volume(state.dataVolume));
  if (format.includes(".Mounts")) return out(state.dataVolume);
  // A container's id and when it started: both stay the same across a run that stopped nothing.
  if (format === "{{.Id}} {{.State.StartedAt}}") return out(`${omb.id} ${omb.started ?? "start-0"}`);
  if (format.includes("com.docker.compose.project")) return out("deploy");
  fail(`fake docker: unknown inspect format: ${format}`, 64);
}

function imageInspect(format, ref) {
  const found = image(ref);
  if (!found) fail(`No such image: ${ref}`);
  if (format === "{{.Id}}") return out(found.id);
  if (format.includes(".RepoDigests")) return found.refs.filter((name) => name.includes("@sha256:")).forEach((name) => out(name));
  // `label`: what the image says it is, when that is not its version (a build of main says the branch).
  if (format.includes("image.version")) return out(found.label ?? (found.version ? `v${found.version}` : ""));
  // `env`: the image's own settings; one with the bots' sandbox says OMB_SERVER_IMAGE=1.
  if (format === "{{json .Config.Env}}") return out(JSON.stringify(found.env ?? ["PATH=/usr/bin"]));
  fail(`fake docker: unknown image format: ${format}`, 64);
}

/** `run … -v a:/from:ro -v b:/to --entrypoint <cmd> <image> <args>`: the command really runs, on the volumes' folders. */
function run(rest) {
  const mounts = {};
  rest.forEach((arg, at) => {
    if (arg !== "-v") return;
    const [source, target] = rest[at + 1].split(":");
    mounts[target] = volume(source);
  });
  const entry = rest[rest.indexOf("--entrypoint") + 1];
  const tail = rest.slice(rest.indexOf("--entrypoint") + 3);
  const script = entry === "sh" ? tail[1] : "";
  if (state.failCopy && entry === "cp") fail("cp: error writing '/to/messages.db': No space left on device");
  // A restore that fails while it copies into its own folder, before the data is touched (a full disk, a killed helper).
  if (state.failRestore && script.includes(".omb-restore")) fail("cp: cannot create regular file '/to/.omb-restore/messages.db': No space left on device");
  if (Object.values(mounts).some((folder) => !folder.startsWith(join(dir, "volumes")))) fail("fake docker: a mount outside the fixture", 64);
  const inFolders = (text) => text.replace(/\/(from|to)(?=[/\s.]|$)/g, (_, name) => mounts[`/${name}`] ?? join(dir, "volumes", "unmounted"));
  // Every /from and /to must become a fixture folder: a script that names one any other way would reach the real disk.
  if (tail.map(inFolders).some((arg) => /(^|[^\w.-])\/(from|to)\b/.test(arg))) fail("fake docker: a container path the fixture cannot map", 64);
  if (script.startsWith("du -sk")) return out(`${state.dataKb ?? 1024}\n${state.freeKb ?? 50_000_000}`);
  const done = spawnSync(entry, tail.map(inFolders), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  stdout.push(done.stdout ?? "");
  stderr.push(done.stderr ?? "");
  if (done.status !== 0) fail(`helper exited ${done.status}`, done.status ?? 1);
  // `corruptCopy`: the copy lands, and then a file in it is not what was copied (a bad disk, a copy cut short).
  if (state.corruptCopy && entry === "cp") {
    delete state.corruptCopy;
    appendFileSync(join(mounts["/to"], "started-by.txt"), "garbled\n");
  }
}

function main() {
  const [verb, ...rest] = args;
  if (verb === "compose") return compose(rest);
  if (verb === "inspect") return inspect(rest[1], rest[2]);
  if (verb === "image" && rest[0] === "inspect") return imageInspect(rest[2], rest[3]);
  if (verb === "pull") {
    const ref = rest.at(-1);
    const found = state.images.find((candidate) => candidate.refs.includes(ref));
    if (!found || state.failPull) fail(`Error response from daemon: manifest for ${ref} not found`);
    found.local = true;
    return;
  }
  if (verb === "tag") return void image(rest[0])?.refs.push(rest[1]);
  if (verb === "run") return run(rest);
  if (verb === "volume") {
    const name = rest.at(-1);
    state.volumeLabels ??= {};
    if (rest[0] === "rm") {
      delete state.volumeLabels[name];
      return rmSync(volume(name), { recursive: true, force: true });
    }
    if (rest[0] === "create") {
      state.volumeLabels[name] = rest.flatMap((arg, at) => (rest[at - 1] === "--label" ? [arg] : []));
      return mkdirSync(volume(name), { recursive: true });
    }
    if (rest[0] === "inspect") return existsSync(volume(name)) ? out(name) : fail(`no such volume: ${name}`);
    if (rest[0] === "ls") {
      const wanted = rest.flatMap((arg, at) => (rest[at - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice("label=".length)] : []));
      return Object.entries(state.volumeLabels).filter(([, labels]) => wanted.every((label) => labels.includes(label))).forEach(([found]) => out(found));
    }
  }
  fail(`fake docker: unknown command: ${line}`, 64);
}

try {
  main();
  save();
  return { code: 0, stdout: stdout.join(""), stderr: stderr.join("") };
} catch (error) {
  if (!(error instanceof Exit)) throw error;
  return { code: error.code, stdout: stdout.join(""), stderr: stderr.join("") };
}
}

/** The `docker` a test puts on PATH when the fake serves: bash's /dev/tcp to `port`, so no Node starts per call. The
 * request is NUL-separated: the working folder, FAKE_DOCKER_DIR, whether OMB_IMAGE is set and its value, the standard
 * input (read only for `compose exec`, which takes it as the real one does), the argument count and the arguments. The
 * answer: the exit code, standard output and standard error, each NUL-terminated. */
export const client = (port) => `#!/bin/bash
input=
if [ "$1" = compose ] && [ "$2" = exec ]; then IFS= read -r -d '' input || true; fi
exec 3<>"/dev/tcp/127.0.0.1/${port}" || exit 70
printf '%s\\0' "$PWD" "$FAKE_DOCKER_DIR" "\${OMB_IMAGE+1}" "\${OMB_IMAGE-}" "$input" "$#" "$@" >&3
IFS= read -r -d '' code <&3; IFS= read -r -d '' out <&3; IFS= read -r -d '' err <&3
printf '%s' "$out"; printf '%s' "$err" >&2
exit "\${code:-70}"
`;

function serve() {
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const fields = buffer.toString("utf8").split("\0");
      if (fields.length < 7) return;
      const count = Number(fields[5]);
      if (fields.length < 7 + count) return;
      const [cwd, dir, set, image, input] = fields;
      const env = { FAKE_DOCKER_DIR: dir, ...(set === "1" ? { OMB_IMAGE: image } : {}) };
      let answer;
      try { answer = dockerCall({ argv: fields.slice(6, 6 + count), cwd, env, readStdin: () => input }); }
      catch (error) { answer = { code: 70, stdout: "", stderr: `fake docker: ${error?.stack ?? error}\n` }; }
      socket.end(`${answer.code}\0${answer.stdout}\0${answer.stderr}\0`);
    });
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
  // It ends with the test that started it.
  process.stdin.on("end", () => process.exit(0)).resume();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.FAKE_DOCKER_SERVE === "1") serve();
  else {
    const answer = dockerCall({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env,
      readStdin: () => { try { readFileSync(0); } catch { /* no standard input */ } } });
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    process.exitCode = answer.code;
  }
}
