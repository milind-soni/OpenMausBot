// The channels behind Update all on Settings → Devices (`guard`: this computer's own page only). The page names saved
// servers by id only: each origin comes from this app's own saved list, and each target from that server's own answer.
import { appUpdater } from "./updater.mjs";
import { appPlan, createUpdateAll, enginesPlan, serverPlan, surveyEngines, surveyServer } from "./update-all-run.mjs";

/** `servers()`: the saved servers Settings checks (`{ id, origin }`); `fetch`: the session that holds their sign-ins;
 * `send(channel, value)`: to this app's own window. */
export function installUpdateAll({ ipcMain, guard, servers, fetch: fetchImpl, send, app = appUpdater() }) {
  /** This app's own server, at 127.0.0.1: the only spelling this app's session adds its owner header to. */
  const ownOrigin = (event) => {
    try {
      const own = new URL(event.senderFrame.url);
      if (own.hostname === "localhost") own.hostname = "127.0.0.1";
      return own.origin;
    } catch {
      return null;
    }
  };
  let looked = new Map();
  const run = createUpdateAll({ fetch: fetchImpl, app, onChange: (view) => send("update-all:state", view) });
  const savedServer = (id) => servers().find((entry) => entry.id === id && entry.origin);

  async function survey(fresh, here) {
    const [answers, own] = await Promise.all([
      Promise.all(servers().filter((entry) => entry.origin).map(async ({ id, origin }) => {
        const looks = await surveyServer(origin, fetchImpl, { fresh });
        return { id, origin, plan: serverPlan(looks), engines: enginesPlan(looks.engines) };
      })),
      here ? surveyEngines(here, fetchImpl, { fresh }) : null,
    ]);
    looked = new Map(answers.map((answer) => [answer.id, answer]));
    return { servers: answers.map(({ id, plan, engines }) => ({ id, plan, engines })), here: enginesPlan(own), app: appPlan(app?.state()), view: run.view() };
  }

  ipcMain.handle("update-all:survey", guard("update-all:survey", (event, fresh) => survey(fresh === true, ownOrigin(event))));
  ipcMain.handle("update-all:state", guard("update-all:state", () => run.view()));
  ipcMain.handle("update-all:start", guard("update-all:start", (event, ids, withApp, engineIds) => {
    const wanted = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
    const chosen = [...looked.values()]
      .filter((answer) => wanted.has(answer.id) && answer.plan.updates && savedServer(answer.id)?.origin === answer.origin)
      .map(({ id, origin, plan }) => ({ id, origin, latest: plan.latest }));
    const here = ownOrigin(event);
    const enginesWanted = new Set(Array.isArray(engineIds) ? engineIds.filter((id) => typeof id === "string") : []);
    const engines = [
      ...(here && enginesWanted.has("here") ? [{ id: "here", origin: here }] : []),
      ...[...looked.values()].filter((answer) => enginesWanted.has(answer.id) && savedServer(answer.id)?.origin === answer.origin)
        .map(({ id, origin }) => ({ id, origin })),
    ];
    return run.start({ servers: chosen, withApp: withApp === true && Boolean(appPlan(app?.state())), engines, here });
  }));
  ipcMain.handle("update-all:retry", guard("update-all:retry", async (event, id) => {
    if (id === "app") return run.retry("app");
    if (typeof id === "string" && id.startsWith("engines:")) {
      const machine = id.slice("engines:".length);
      const origin = machine === "here" ? ownOrigin(event) : savedServer(machine)?.origin;
      return origin ? run.retry(id, { origin }) : run.view();
    }
    const entry = typeof id === "string" ? savedServer(id) : undefined;
    if (!entry) return run.view();
    const plan = serverPlan(await surveyServer(entry.origin, fetchImpl, { fresh: true }));
    if (plan.updates) return run.retry(id, { origin: entry.origin, latest: plan.latest });
    if (plan.why === "up-to-date") return run.retry(id, { origin: entry.origin, current: true });
    return run.retry(id, { failure: { why: plan.why, ...(plan.command ? { command: plan.command } : {}) } });
  }));
}
