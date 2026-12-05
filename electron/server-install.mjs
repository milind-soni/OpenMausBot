// Add a server from Settings → Devices with no terminal: over the person's own ssh, check the machine, install MausBot's
// server in their home folder, keep it running as their user, open a tunnel to it and pair this app through that tunnel.
// Each step is safe to run again, so running the whole thing again repairs or updates what is there.
import {
  compareVersions, DEFAULT_INSTALL_FOLDER, DEFAULT_REMOTE_PORT, installKey, installScript, parseLine, preflightScript, preflightVerdict, redact,
  serviceLayout, sshProblem, sshTarget, startScript, uninstallScript, validFolder, validPort, validVersion,
} from "./server-install-plan.mjs";

export const STEPS = ["connect", "check", "install", "start", "pair"];

const idle = () => ({ status: "idle", steps: Object.fromEntries(STEPS.map((step) => [step, "waiting"])), notes: [] });

/** The view after `event`: what the page draws. Pure, so the order of steps is tested on its own. */
export function nextView(view, event) {
  switch (event.type) {
    case "begin":
      return { ...idle(), status: "running", target: event.target, name: event.name, steps: { ...idle().steps, connect: "running" } };
    case "step": {
      const at = STEPS.indexOf(event.step);
      const steps = Object.fromEntries(STEPS.map((step, index) => [step, index < at ? "done" : index === at ? "running" : "waiting"]));
      return { ...view, steps, detail: undefined };
    }
    case "skip":
      return { ...view, steps: { ...view.steps, [event.step]: "done" } };
    case "detail":
      return { ...view, detail: event.detail };
    case "facts":
      return { ...view, machine: { ...view.machine, ...event.machine } };
    case "note":
      return view.notes.includes(event.note) ? view : { ...view, notes: [...view.notes, event.note] };
    case "fail": {
      const step = STEPS.find((name) => view.steps[name] === "running") ?? "connect";
      return { ...view, status: "failed", detail: undefined, steps: { ...view.steps, [step]: "failed" }, failure: { step, code: event.code, detail: redact(event.detail ?? "").slice(0, 600) } };
    }
    case "done":
      return { ...view, status: "done", detail: undefined, steps: Object.fromEntries(STEPS.map((step) => [step, "done"])), result: event.result };
    case "cancel":
      return idle();
    default:
      return view;
  }
}

class Stop extends Error {
  constructor(code, detail = "") { super(code); this.code = code; this.detail = detail; }
}

/**
 * `client`: ssh-client. `tunnels`: ssh-tunnels. `environments()`: the saved list; `save(entry)`: adds or updates one
 * remote entry and returns its id. `fetch`: Node's own (no browser headers), for the server's loopback routes through the
 * tunnel; `sessionFetch`: the window's session, which keeps the sign-in cookie. `freePort()`: a free port here.
 */
export function createServerInstall({ client, tunnels, environments, save, fetch: fetchImpl = fetch, sessionFetch, version, deviceLabel, freePort, ownEnvironmentId = async () => null, onChange = () => {}, newId }) {
  let view = idle();
  let controller = null;
  const emit = (event) => { view = nextView(view, event); onChange(view); return view; };

  /** `connected`: this run already reached the machine, so ssh failing now is the connection dropping, not a sign-in. */
  async function script(target, text, { sshPort, step, signal, connected = false }) {
    const facts = {};
    let failure = null;
    let heard = false;
    const { code, stderr } = await client.run(target, text, {
      sshPort, signal,
      onLine: (line) => {
        heard = true;
        const parsed = parseLine(line);
        if (!parsed) return;
        if (parsed.kind === "fact") facts[parsed.key] = parsed.value;
        else if (parsed.kind === "step") emit({ type: "detail", detail: parsed.step });
        else if (parsed.kind === "fail") failure = parsed;
      },
    });
    if (signal?.aborted) throw new Stop("cancelled");
    if (failure) throw new Stop(failure.code, failure.detail);
    // 255 is ssh's own failure; a script that ran prints its own reason.
    if (code !== 0) {
      const detail = redact(stderr.trim().split("\n").slice(-3).join(" "));
      if (code !== 255) throw new Stop(`${step}-exit`, detail);
      const problem = sshProblem(stderr);
      // Once it got in, ssh stopping with no reason of its own (or the far end hanging up) is the connection dropping.
      throw new Stop((connected || heard) && (problem === "other" || problem === "unreachable") ? "ssh-dropped" : `ssh-${problem}`, detail);
    }
    return facts;
  }

  async function signedIn(origin) {
    try {
      const response = await sessionFetch(`${origin}/api/auth/session`, { credentials: "include", cache: "no-store", redirect: "error" });
      return response.ok && (await response.json())?.kind === "session";
    } catch { return false; }
  }

  /** `install`: installKey of the install's id there. The same install reached by another name (an ssh config alias,
   * then user@address) is the entry already saved: one row, one tunnel, one sign-in. So is the same target and folder
   * whatever its id (the same place, its install replaced, as after a wipe and Set up again). Two installs reached by
   * different targets (machines cloned from one template) stay two. */
  async function pair({ id, target, sshPort, remotePort, folder, name, install }) {
    const here = environments().filter((entry) => entry.ssh && (entry.ssh.folder ?? DEFAULT_INSTALL_FOLDER) === folder);
    const existing = (install ? here.find((entry) => entry.ssh.install === install) : undefined) ?? here.find((entry) => entry.ssh.target === target);
    const localPort = existing?.ssh?.localPort ?? await freePort();
    const ssh = { target, ...(sshPort ? { sshPort } : {}), remotePort, localPort, folder, ...(install ? { install } : {}) };
    const entryId = existing?.id ?? id;
    tunnels.ensure(entryId, ssh);
    if (!(await tunnels.ready(entryId, 25_000))) {
      if (!existing) tunnels.stop(entryId);
      throw new Stop("tunnel", tunnels.view()[entryId]?.problem ?? "");
    }
    const origin = `http://127.0.0.1:${localPort}`;
    try {
      const descriptor = await (await fetchImpl(`${origin}/.well-known/openmausbot/environment`, { signal: AbortSignal.timeout(6_000) })).json();
      if (typeof descriptor?.environmentId !== "string") throw new Stop("notMausBot");
      if (descriptor.environmentId === await ownEnvironmentId()) throw new Stop("itself");
      // The Host name the person picked is the name they know it by; an address typed in is not.
      const label = name || existing?.name || (target.includes("@") ? descriptor.label || target : target);
      // Set up again on a server this app is still signed in to: no new sign-in to pile up there.
      if (existing && await signedIn(origin)) return { id: save({ id: entryId, origin, name: label, ssh }), name: label, version: descriptor.version ?? null };
      const minted = await fetchImpl(`${origin}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: deviceLabel }), signal: AbortSignal.timeout(10_000) });
      const body = await minted.json().catch(() => ({}));
      if (minted.status === 401 || minted.status === 403) throw new Stop("protected");
      if (!minted.ok || typeof body.code !== "string") throw new Stop("mint", String(minted.status));
      const redeemed = await sessionFetch(`${origin}/api/auth/pair`, {
        method: "POST", credentials: "include", redirect: "error", cache: "no-store",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ code: body.code, cookie: true, label: deviceLabel }),
      });
      if (!redeemed.ok) throw new Stop("redeem", String(redeemed.status));
      return { id: save({ id: entryId, origin, name: label, ssh }), name: label, version: descriptor.version ?? null };
    } catch (error) {
      if (!existing) tunnels.stop(entryId);
      throw error instanceof Stop ? error : new Stop("pair", error?.message ?? "");
    }
  }

  async function run(input, signal) {
    const { target, sshPort, folder, port, name } = input;
    emit({ type: "begin", target, name });
    await script(target, "printf '@@done\\n'\n", { sshPort, step: "connect", signal });
    emit({ type: "step", step: "check" });
    const facts = await script(target, preflightScript({ folder, port, version: validVersion(version) ? version : null }), { sshPort, step: "check", signal, connected: true });
    emit({ type: "facts", machine: { user: /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/.test(facts.user ?? "") ? facts.user : null, os: facts.os, arch: facts.arch, diskMb: Number(facts.disk_mb) || null, node: facts.node, docker: facts.docker === "yes", installed: facts.installed === "none" ? null : facts.installed } });
    const verdict = preflightVerdict(facts);
    if (!verdict.ok) throw new Stop(`machine-${verdict.blocker}`);
    for (const note of verdict.notes) emit({ type: "note", note });
    emit({ type: "step", step: "install" });
    // A newer MausBot there (set up from a newer app) is kept, never put back to this app's version: repaired as it is.
    const there = validVersion(facts.installed) ? facts.installed : null;
    const kept = there && compareVersions(there, version) === 1 ? there : null;
    if (kept) { emit({ type: "note", note: "kept" }); emit({ type: "detail", detail: "kept" }); }
    // A server that answers on the port but isn't this install's (the desktop app on that Mac, one started by hand) is
    // left alone: the install takes the next free port.
    const installed = await script(target, installScript({ folder, version: kept ?? version, floor: there, platform: verdict.platform, port }), { sshPort, step: "install", signal, connected: true });
    const remotePort = Number(installed.port);
    if (!validPort(remotePort)) throw new Stop("port");
    emit({ type: "step", step: "start" });
    const upToDate = facts.port !== "none" && facts.running === "yes" && facts.installed === installed.version;
    if (!upToDate) {
      const started = await script(target, startScript({ keep: verdict.keep, layout: serviceLayout({ home: facts.home, folder, port: remotePort }), port: remotePort }), { sshPort, step: "start", signal, connected: true });
      if (started.linger === "yes") view = { ...view, notes: view.notes.filter((note) => note !== "linger") };
    }
    emit({ type: "step", step: "pair" });
    return pair({ id: newId(), target, sshPort, remotePort, folder, name, install: installKey({ install_id: installed.install_id, user: facts.user }) });
  }

  return {
    view: () => view,
    /** `input`: `{ target, name?, sshPort?, port?, folder? }` as typed; refused unless every value is one a script may hold. */
    start(input) {
      if (view.status === "running") return view;
      const parsed = sshTarget(input?.target);
      const folder = input?.folder || DEFAULT_INSTALL_FOLDER;
      const port = input?.port ?? DEFAULT_REMOTE_PORT;
      const sshPort = input?.sshPort ?? null;
      if (!parsed.ok) return emit({ type: "fail", code: `target-${parsed.problem}` });
      if (!validFolder(folder) || !validPort(port) || (sshPort !== null && !(Number.isInteger(sshPort) && sshPort > 0 && sshPort < 65536))) return emit({ type: "fail", code: "options" });
      const name = typeof input?.name === "string" ? input.name.trim().slice(0, 60) : "";
      controller = new AbortController();
      const signal = controller.signal;
      void run({ target: parsed.target, sshPort, folder, port, name }, signal)
        .then((result) => emit({ type: "done", result }))
        .catch((error) => { if (!signal.aborted) emit({ type: "fail", code: error instanceof Stop ? error.code : "unexpected", detail: error instanceof Stop ? error.detail : error?.message }); })
        .finally(() => { if (controller?.signal === signal) controller = null; });
      return view;
    },
    cancel() {
      controller?.abort();
      controller = null;
      return emit({ type: "cancel" });
    },
    /** Stops the service there and forgets it here. The data stays unless `removeData`. */
    async uninstall(id, removeData = false) {
      const entry = environments().find((candidate) => candidate.id === id && candidate.ssh);
      if (!entry) return { ok: false, problem: "gone" };
      let busy = false;
      const { code, stderr } = await client.run(entry.ssh.target, uninstallScript({ folder: entry.ssh.folder ?? DEFAULT_INSTALL_FOLDER, removeData: removeData === true }), {
        sshPort: entry.ssh.sshPort,
        onLine: (line) => { if (parseLine(line)?.code === "busy") busy = true; },
      });
      // `busy`: a setup is still running there; the uninstall waited for it, then left everything as it was.
      if (code !== 0) return { ok: false, problem: busy ? "busy" : code === 255 ? sshProblem(stderr) : "other" };
      tunnels.stop(id);
      return { ok: true };
    },
  };
}

/** The channels behind it, on this computer's own page only (`guard`). `send(channel, value)`: to that page. */
export function installServerInstall({ ipcMain, guard, send, install, tunnels, client, forget }) {
  ipcMain.handle("server-install:hosts", guard("server-install:hosts", () => client.hosts()));
  ipcMain.handle("server-install:state", guard("server-install:state", () => install.view()));
  ipcMain.handle("server-install:start", guard("server-install:start", (_event, input) => install.start(input && typeof input === "object" ? {
    target: typeof input.target === "string" ? input.target : "",
    name: typeof input.name === "string" ? input.name : "",
    ...(Number.isInteger(input.sshPort) ? { sshPort: input.sshPort } : {}),
    ...(Number.isInteger(input.port) ? { port: input.port } : {}),
    ...(typeof input.folder === "string" && input.folder ? { folder: input.folder } : {}),
  } : {})));
  ipcMain.handle("server-install:cancel", guard("server-install:cancel", () => install.cancel()));
  ipcMain.handle("server-install:tunnels", guard("server-install:tunnels", () => tunnels.view()));
  ipcMain.handle("server-install:reconnect", guard("server-install:reconnect", (_event, id) => tunnels.reconnect(String(id))));
  ipcMain.handle("server-install:uninstall", guard("server-install:uninstall", async (_event, id, removeData) => {
    const result = await install.uninstall(String(id), removeData === true);
    if (result.ok) await forget(String(id));
    return result;
  }));
  return { stateChanged: (view) => send("server-install:state", view), tunnelsChanged: (view) => send("server-install:tunnels", view) };
}
