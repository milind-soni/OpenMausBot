import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installKey } from "./server-install-plan.mjs";
import { createServerInstall, nextView, STEPS } from "./server-install.mjs";
import { createSshTunnels } from "./ssh-tunnels.mjs";

const LINUX = ["os=Linux", "arch=x86_64", "home=/home/maus", "user=maus", "libc=glibc", "disk_mb=50000", "node=none", "docker=no", "fetch=curl", "sha=sha256sum", "tar=yes", "systemd_user=yes", "linger=no", "tailscale=no", "installed=none", "port=none", "running=no"];

/** An ssh client whose scripts answer by what they are: the connect check, the preflight, install, start. */
function fakeClient({ connect = { code: 0, stderr: "" }, facts = LINUX, install = ["@@step node", "@@step package", "@@fact port=8799", "@@fact version=0.1.193", "@@done"], start = ["@@step wait", "@@fact linger=no", "@@done"], drop = {} } = {}) {
  const runs = [];
  return {
    runs,
    async run(target, script, { onLine } = {}) {
      runs.push({ target, script });
      const kind = script.startsWith("printf '@@done") ? "connect" : /fact os/.test(script) ? "check" : /npm install/.test(script) ? "install" : /systemctl --user restart|launchctl bootstrap/.test(script) ? "start" : "other";
      if (kind === "connect") { if (connect.code === 0) onLine?.("@@done"); return connect; }
      const lines = kind === "check" ? [...facts.map((fact) => `@@fact ${fact}`), "@@done"] : kind === "install" ? install : kind === "start" ? start : ["@@done"];
      // `drop[kind]`: ssh's stderr when the connection goes partway through that script.
      if (drop[kind] !== undefined) { onLine?.(lines[0]); return { code: 255, stderr: drop[kind] }; }
      for (const line of lines) onLine?.(line);
      return { code: lines.some((line) => line.startsWith("@@fail")) ? 1 : 0, stderr: "" };
    },
  };
}

function fakeTunnels({ up = true } = {}) {
  const opened = new Map();
  return {
    opened,
    stopped: [],
    ensure(id, ssh) { opened.set(id, ssh); },
    ready: async () => up,
    stop(id) { this.stopped.push(id); opened.delete(id); },
    view: () => ({}),
  };
}

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function fakeFetch({ mint = json(200, { code: "ABCD-EFGH-JKLM", credential: "omb_pair_x" }), signedIn = false } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      if (url.endsWith("/.well-known/openmausbot/environment")) return json(200, { environmentId: "env-remote", label: "box", version: "0.1.193" });
      if (url.endsWith("/api/auth/pairing")) return mint;
      throw new Error(`unexpected ${url}`);
    },
    session: async (url, init) => {
      calls.push({ url, init, session: true });
      return url.endsWith("/api/auth/session") ? (signedIn ? json(200, { kind: "session" }) : json(401, {})) : json(200, { session: {} });
    },
  };
}

function setup(overrides = {}) {
  const saved = [];
  const client = overrides.client ?? fakeClient();
  const tunnels = overrides.tunnels ?? fakeTunnels();
  const net = overrides.net ?? fakeFetch();
  const views = [];
  const install = createServerInstall({
    client, tunnels, version: "0.1.193", deviceLabel: "laptop", freePort: async () => 47_001, newId: () => "new-id",
    environments: () => overrides.environments ?? [], save: (entry) => { saved.push(entry); return entry.id; },
    fetch: net.fetch, sessionFetch: net.session, ownEnvironmentId: async () => "env-local", onChange: (view) => views.push(view),
  });
  const settled = () => new Promise((resolve) => {
    const check = () => (install.view().status === "running" ? setTimeout(check, 1) : resolve(install.view()));
    check();
  });
  return { install, client, tunnels, net, saved, views, settled };
}

test("the view moves through the steps in order and keeps what failed", () => {
  let view = nextView({}, { type: "begin", target: "mini", name: "" });
  assert.deepEqual(view.steps, { connect: "running", check: "waiting", install: "waiting", start: "waiting", pair: "waiting" });
  view = nextView(view, { type: "step", step: "install" });
  assert.deepEqual(Object.values(view.steps), ["done", "done", "running", "waiting", "waiting"]);
  view = nextView(view, { type: "detail", detail: "package" });
  assert.equal(view.detail, "package");
  view = nextView(view, { type: "fail", code: "package", detail: "npm ERR! code ETIMEDOUT omb_pair_abcdefghijkl" });
  assert.equal(view.status, "failed");
  assert.deepEqual(view.failure, { step: "install", code: "package", detail: "npm ERR! code ETIMEDOUT omb_…" });
  assert.equal(view.steps.install, "failed");
  assert.equal(nextView(view, { type: "cancel" }).status, "idle");
  assert.deepEqual(STEPS, ["connect", "check", "install", "start", "pair"]);
});

test("a fresh Linux machine: install, start, tunnel, pair, then saved with its ssh details", async () => {
  const { install, client, tunnels, net, saved, settled } = setup();
  install.start({ target: "maus@10.0.0.5", name: "Box" });
  const view = await settled();
  assert.equal(view.status, "done", JSON.stringify(view.failure));
  assert.deepEqual(view.result, { id: "new-id", name: "Box", version: "0.1.193" });
  assert.deepEqual(view.notes, ["linger"]);
  assert.equal(view.machine.user, "maus");
  assert.deepEqual(client.runs.map((run) => run.target), Array(4).fill("maus@10.0.0.5"));
  assert.deepEqual(tunnels.opened.get("new-id"), { target: "maus@10.0.0.5", remotePort: 8799, localPort: 47_001, folder: ".openmausbot-server" });
  assert.deepEqual(saved, [{ id: "new-id", origin: "http://127.0.0.1:47001", name: "Box", ssh: { target: "maus@10.0.0.5", remotePort: 8799, localPort: 47_001, folder: ".openmausbot-server" } }]);
  const mint = net.calls.find((call) => call.url.endsWith("/api/auth/pairing"));
  assert.equal(mint.session, undefined, "minted with a plain fetch, never the window's session");
  const redeem = net.calls.find((call) => call.url.endsWith("/api/auth/pair"));
  assert.equal(redeem.session, true);
  assert.deepEqual(JSON.parse(redeem.init.body), { code: "ABCD-EFGH-JKLM", cookie: true, label: "laptop" });
});

test("a server picked by its Host name is called that; one typed as an address, what it calls itself", async () => {
  for (const [target, name] of [["box", "box"], ["maus@10.0.0.5", "box-label"]]) {
    const net = fakeFetch();
    const inner = net.fetch;
    net.fetch = async (url, init) => (url.endsWith("/environment") ? json(200, { environmentId: "env-remote", label: "box-label", version: "0.1.193" }) : inner(url, init));
    const { install, saved, settled } = setup({ net });
    install.start({ target });
    assert.equal((await settled()).status, "done");
    assert.equal(saved[0].name, name);
  }
});

test("running it again on a server already up to date skips the restart and keeps the saved entry and port", async () => {
  const environments = [{ id: "kept", name: "Box", origin: "http://127.0.0.1:47555", ssh: { target: "box", remotePort: 8801, localPort: 47_555, folder: ".openmausbot-server" } }];
  const facts = LINUX.map((fact) => (fact === "installed=none" ? "installed=0.1.193" : fact === "running=no" ? "running=yes" : fact === "port=none" ? "port=8801" : fact));
  const { install, client, saved, net, settled } = setup({ environments, net: fakeFetch({ signedIn: true }), client: fakeClient({ facts, install: ["@@fact port=8801", "@@fact version=0.1.193", "@@done"] }) });
  install.start({ target: "box" });
  const view = await settled();
  assert.equal(view.status, "done");
  assert.equal(client.runs.some((run) => /systemctl --user restart/.test(run.script)), false);
  assert.equal(saved[0].id, "kept");
  assert.equal(saved[0].ssh.localPort, 47_555);
  assert.equal(saved[0].name, "Box");
  assert.equal(net.calls.some((call) => call.url.endsWith("/api/auth/pairing")), false, "still signed in: no new sign-in there");
});

test("a MausBot already answering there that this app didn't set up is left alone: installed beside it", async () => {
  const facts = LINUX.map((fact) => (fact === "running=no" ? "running=yes" : fact));
  const { install, client, saved, settled } = setup({ client: fakeClient({ facts, install: ["@@fact port=8801", "@@fact version=0.1.193", "@@done"] }) });
  install.start({ target: "box" });
  const view = await settled();
  assert.equal(view.status, "done");
  assert.equal(client.runs.length, 4, "installed and started its own");
  assert.equal(saved[0].ssh.remotePort, 8801);
});

test("failures name their step and what stopped them", async (t) => {
  await t.test("ssh refuses the key", async () => {
    const { install, settled } = setup({ client: fakeClient({ connect: { code: 255, stderr: "maus@box: Permission denied (publickey)." } }) });
    install.start({ target: "maus@box" });
    const view = await settled();
    assert.deepEqual([view.status, view.failure.step, view.failure.code], ["failed", "connect", "ssh-auth"]);
  });
  await t.test("a machine that can't be used", async () => {
    const { install, client, settled } = setup({ client: fakeClient({ facts: LINUX.map((fact) => (fact === "libc=glibc" ? "libc=musl" : fact)) }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.deepEqual([view.failure.step, view.failure.code], ["check", "machine-musl"]);
    assert.equal(client.runs.length, 2, "nothing installed");
  });
  await t.test("npm fails", async () => {
    const { install, settled } = setup({ client: fakeClient({ install: ["@@step package", "@@fail package npm ERR! network"] }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.deepEqual([view.failure.step, view.failure.code, view.failure.detail], ["install", "package", "npm ERR! network"]);
  });
  await t.test("the tunnel doesn't come up, and its held tunnel is closed", async () => {
    const tunnels = fakeTunnels({ up: false });
    const { install, settled } = setup({ tunnels });
    install.start({ target: "box" });
    const view = await settled();
    assert.deepEqual([view.failure.step, view.failure.code], ["pair", "tunnel"]);
    assert.deepEqual(tunnels.stopped, ["new-id"]);
  });
  await t.test("a server that asks for a sign-in code", async () => {
    const { install, saved, settled } = setup({ net: fakeFetch({ mint: json(403, { error: "shared server" }) }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.deepEqual([view.failure.step, view.failure.code], ["pair", "protected"]);
    assert.deepEqual(saved, []);
  });
  await t.test("an address that isn't one", async () => {
    const { install, client } = setup();
    const view = install.start({ target: "-oProxyCommand=id" });
    assert.deepEqual([view.status, view.failure.code], ["failed", "target-host"]);
    assert.equal(client.runs.length, 0);
  });
  await t.test("Advanced values out of range", () => {
    const { install } = setup();
    assert.equal(install.start({ target: "box", folder: "../../etc" }).failure.code, "options");
    assert.equal(install.start({ target: "box", port: 22 }).failure.code, "options");
  });
});

test("cancel stops the run and goes back to the start", async () => {
  let release;
  const client = { runs: [], run: (_target, _script, { signal }) => new Promise((resolve) => { release = () => resolve({ code: 255, stderr: "" }); signal?.addEventListener("abort", () => release()); }) };
  const { install } = setup({ client });
  install.start({ target: "box" });
  assert.equal(install.view().status, "running");
  assert.equal(install.cancel().status, "idle");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(install.view().status, "idle");
});

/** A child process that stands for `ssh -N -L`. */
function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => { child.killed = true; setImmediate(() => child.emit("close", null)); };
  return child;
}

test("tunnels: up once the server answers, down with a reason and opened again, closed with their entry", async () => {
  const children = [];
  let answering = true;
  const timers = { setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), clearTimeout };
  const tunnels = createSshTunnels({
    client: { forward: () => { const child = fakeChild(); children.push(child); return child; } },
    fetch: async () => (answering ? json(200, { app: "openmausbot" }) : json(502, {})),
    timers,
  });
  const ssh = { target: "box", remotePort: 8799, localPort: 47_100, folder: ".openmausbot-server" };
  tunnels.sync([{ id: "a", ssh }, { id: "plain", origin: "https://x" }]);
  assert.equal(await tunnels.ready("a", 500), true);
  assert.deepEqual(tunnels.view(), { a: { state: "up" } });
  answering = false;
  children[0].stderr.emit("data", "bind [127.0.0.1]:47100: Address already in use\n");
  children[0].emit("close", 255);
  assert.deepEqual(tunnels.view().a, { state: "down", problem: "port" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(children.length >= 2, "opened again after the backoff");
  const held = { ...ssh, localPort: 47_101 };
  tunnels.ensure("pending", held);
  tunnels.sync([{ id: "a", ssh }]);
  assert.ok(tunnels.view().pending, "a tunnel opened for an entry about to be saved survives a sync");
  tunnels.sync([]);
  assert.ok(!tunnels.view().a);
  tunnels.stopAll();
  assert.deepEqual(tunnels.view(), {});
});

const withFacts = (patch) => [...LINUX.filter((fact) => !Object.hasOwn(patch, fact.split("=")[0])), ...Object.entries(patch).map(([key, value]) => `${key}=${value}`)];
const versionIn = (client) => /VERSION='([^']*)'/.exec(client.runs.find((run) => /npm install/.test(run.script)).script)[1];

const floorIn = (client) => /FLOOR='([^']*)'/.exec(client.runs.find((run) => /npm install/.test(run.script)).script)[1];

test("a server already newer than this app is kept, never downgraded, and the page says so", async () => {
  for (const newer of ["0.1.200", "3.0.0-beta.1"]) {
    const facts = withFacts({ installed: newer, running: "yes", port: "8801" });
    const { install, client, views, settled } = setup({ client: fakeClient({ facts, install: ["@@fact port=8801", `@@fact version=${newer}`, "@@done"] }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.equal(view.status, "done", JSON.stringify(view.failure));
    assert.equal(versionIn(client), newer, "repaired at the version it runs, not this app's 0.1.193");
    assert.equal(floorIn(client), newer, "and never below it");
    assert.equal(client.runs.some((run) => /systemctl --user restart/.test(run.script)), false, "running and current: left as it is");
    assert.ok(view.notes.includes("kept"));
    assert.equal(view.machine.installed, newer);
    assert.ok(views.some((step) => step.steps.install === "running" && step.detail === "kept"), "the install step says it keeps it");
  }
});

test("an older or unreadable version there is updated to this app's, never below what is there", async () => {
  for (const [installed, floor] of [["0.1.99", "0.1.99"], ["0.1.193", "0.1.193"], ["0.1.193-rc.1", "0.1.193-rc.1"], ["none", ""], ["1.2", ""]]) {
    const { install, client, settled } = setup({ client: fakeClient({ facts: withFacts({ installed }) }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.equal(view.status, "done", installed);
    assert.equal(versionIn(client), "0.1.193", installed);
    assert.equal(floorIn(client), floor, installed);
    assert.equal(view.notes.includes("kept"), false, installed);
  }
});

test("one install reached by another name is the entry already saved; template clones stay separate", async () => {
  const ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const installing = (id) => ["@@step package", ...(id ? [`@@fact install_id=${id}`] : []), "@@fact port=8799", "@@fact version=0.1.193", "@@done"];
  const key = installKey({ install_id: ID, user: "maus" });
  const saved0 = { id: "kept", name: "Box", origin: "http://127.0.0.1:47555", ssh: { target: "box", remotePort: 8799, localPort: 47_555, folder: ".openmausbot-server", install: key } };
  // Machines cloned from one template share the machine id, host keys, host name, user and folder: only the id each
  // install wrote tells them apart.
  const template = { machine_id: "4c4c4544004d3510804bb4c04f4e3732", hostname: "ubuntu" };

  const same = setup({ environments: [saved0], net: fakeFetch({ signedIn: true }), client: fakeClient({ facts: withFacts(template), install: installing(ID) }) });
  same.install.start({ target: "maus@10.0.0.5" });
  assert.equal((await same.settled()).status, "done");
  assert.deepEqual(same.saved, [{ id: "kept", origin: "http://127.0.0.1:47555", name: "Box", ssh: { target: "maus@10.0.0.5", remotePort: 8799, localPort: 47_555, folder: ".openmausbot-server", install: key } }]);
  assert.deepEqual([...same.tunnels.opened.keys()], ["kept"]);
  assert.equal(same.net.calls.some((call) => call.url.endsWith("/api/auth/pairing")), false, "still signed in: no second sign-in");

  for (const [label, facts, input, id, environments] of [
    ["a template clone (its own install id)", template, { target: "maus@10.0.0.6" }, "1f1e2d3c4b5a69788796a5b4c3d2e1f0", [saved0]],
    ["another user there", { ...template, user: "other" }, { target: "other@10.0.0.5" }, ID, [saved0]],
    ["another folder there", template, { target: "maus@10.0.0.5", folder: "srv2" }, ID, [saved0]],
  ]) {
    const other = setup({ environments, client: fakeClient({ facts: withFacts(facts), install: installing(id) }) });
    other.install.start(input);
    assert.equal((await other.settled()).status, "done", label);
    assert.equal(other.saved[0].id, "new-id", label);
    assert.equal(other.saved[0].ssh.localPort, 47_001, label);
    assert.deepEqual([...other.tunnels.opened.keys()], ["new-id"], label);
  }

  // The server was wiped and set up again by the same name: a new install id, the same place, the same row.
  const wiped = setup({ environments: [saved0], client: fakeClient({ facts: withFacts(template), install: installing("1f1e2d3c4b5a69788796a5b4c3d2e1f0") }) });
  wiped.install.start({ target: "box" });
  assert.equal((await wiped.settled()).status, "done");
  assert.deepEqual([wiped.saved[0].id, wiped.saved[0].ssh.localPort, wiped.saved[0].ssh.install], ["kept", 47_555, installKey({ install_id: "1f1e2d3c4b5a69788796a5b4c3d2e1f0", user: "maus" })]);
  assert.deepEqual([...wiped.tunnels.opened.keys()], ["kept"]);

  // Saved before installs had ids: found by its target only, never by anything about the machine, and it learns the id.
  const old = { ...saved0, ssh: { ...saved0.ssh, install: undefined } };
  const learns = setup({ environments: [old], client: fakeClient({ facts: withFacts(template), install: installing(ID) }) });
  learns.install.start({ target: "box" });
  assert.equal((await learns.settled()).status, "done");
  assert.deepEqual([learns.saved[0].id, learns.saved[0].ssh.install], ["kept", key]);
  const elsewhere = setup({ environments: [old], client: fakeClient({ facts: withFacts(template), install: installing(ID) }) });
  elsewhere.install.start({ target: "maus@10.0.0.5" });
  assert.equal((await elsewhere.settled()).status, "done");
  assert.equal(elsewhere.saved[0].id, "new-id", "another name and no id saved: not assumed to be the same");
  // A box that couldn't write an id: the target alone, as before.
  const noId = setup({ environments: [saved0], client: fakeClient({ facts: withFacts(template), install: installing(null) }) });
  noId.install.start({ target: "box" });
  assert.equal((await noId.settled()).status, "done");
  assert.equal(noId.saved[0].id, "kept");
});

test("another setup still running there, and a newer version it can't repair, each say so", async () => {
  for (const [line, code] of [["@@fail busy Another setup is running there", "busy"], ["@@fail newerMissing 0.1.200 isn't on npm", "newerMissing"]]) {
    const { install, settled } = setup({ client: fakeClient({ install: [line] }) });
    install.start({ target: "box" });
    const view = await settled();
    assert.deepEqual([view.failure.step, view.failure.code], ["install", code]);
  }
});

test("a connection that drops partway through says so, not that the sign-in failed", async (t) => {
  for (const [kind, stderr] of [["install", ""], ["install", "Connection to 203.0.113.7 closed by remote host."], ["start", "client_loop: send disconnect: Broken pipe"], ["check", ""]]) {
    await t.test(`${kind}: ${JSON.stringify(stderr)}`, async () => {
      const { install, settled } = setup({ client: fakeClient({ drop: { [kind]: stderr } }) });
      install.start({ target: "box" });
      const view = await settled();
      assert.deepEqual([view.failure.step, view.failure.code], [kind, "ssh-dropped"]);
    });
  }
  await t.test("before it ever got in, ssh's silence is still a sign-in problem", async () => {
    const { install, settled } = setup({ client: fakeClient({ connect: { code: 255, stderr: "" } }) });
    install.start({ target: "box" });
    assert.equal((await settled()).failure.code, "ssh-other");
  });
  await t.test("a refused key later on is still a refused key", async () => {
    const { install, settled } = setup({ client: fakeClient({ drop: { install: "maus@box: Permission denied (publickey)." } }) });
    install.start({ target: "box" });
    assert.equal((await settled()).failure.code, "ssh-auth");
  });
});

test("a home that can't run programs stops at the check, with its own reason", async () => {
  const { install, client, settled } = setup({ client: fakeClient({ facts: withFacts({ exec: "no" }) }) });
  install.start({ target: "box" });
  const view = await settled();
  assert.deepEqual([view.failure.step, view.failure.code], ["check", "machine-noexec"]);
  assert.equal(client.runs.length, 2, "nothing installed");
});

test("uninstall while a setup still runs there says busy and forgets nothing", async () => {
  const client = { runs: [], async run(_target, _script, { onLine }) { onLine?.("@@fail busy Another setup is running there"); return { code: 1, stderr: "" }; } };
  const environments = [{ id: "kept", name: "Box", origin: "http://127.0.0.1:47555", ssh: { target: "box", remotePort: 8799, localPort: 47_555, folder: ".openmausbot-server" } }];
  const { install, tunnels } = setup({ client, environments });
  assert.deepEqual(await install.uninstall("kept"), { ok: false, problem: "busy" });
  assert.deepEqual(tunnels.stopped, []);
});
