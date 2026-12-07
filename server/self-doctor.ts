// The setup check a bot runs from chat (app_settings doctor). The check list follows Hermes Agent's doctor (MIT,
// Nous Research: DOCTOR_CHECKS in hermes_cli/doctor.py at 66f987f4137fd0ebab35ffc42fa26773601956d1), mapped onto what
// OpenMausBot can look at.
//
// Security invariant: it only looks. Nothing here writes a file, changes a setting, starts a sign-in or reads a secret's
// value (only whether one is set). A turn that is not the owner's own sees only its own things: its bot, its engine and
// the computers its person lent; checks of the whole server are not run for it.
import { placePath } from "./app-settings/places.ts";
import type { DoctorReport } from "./doctor/types.ts";
import { isNewerVersion } from "./update-check.ts";

export type Viewer = { owner: true } | { owner: false; botId: string };

export interface SelfEngine {
  id: string;
  name: string;
  state: "available" | "unavailable";
  reason?: string;
  signedIn?: boolean;
  missing?: boolean;
  installing?: boolean;
  busy?: boolean;
  /** Why it can't run and how to connect it, as Settings' provider card and list_models say it. */
  hint?: { why: string; connect: string };
}

export interface SelfBot {
  id: string;
  name: string;
  /** The engine saved in the bot's settings. */
  instanceId?: string;
  /** The engine this conversation runs on, when it is this bot's and differs from the saved one. */
  runsOn?: string;
}

export interface SelfComputer {
  name: string;
  online: boolean;
  lent: boolean;
  lastSeenAt?: number;
}

export interface SelfPlace {
  name: string;
  kind: string;
  seen?: number;
  away?: boolean;
}

export interface SelfDoctorFacts {
  version: string;
  now(): number;
  bots(): SelfBot[];
  engines(): SelfEngine[];
  /** The newest release this install would update to; null when it updates itself or the check could not be made. */
  latest(): Promise<{ latest?: string; available: boolean; command?: string } | null>;
  /** The computers this turn's person lent, already narrowed to that person. */
  computers(): SelfComputer[];
  /** The person's other places, as their app last listed them. */
  places(): SelfPlace[];
  disk(): { free: number; total: number } | null;
  /** The data doctor's own checks, looking only. */
  data(): DoctorReport;
  /** Problems the data doctor found at this version's first start, by check id. */
  dataAtStart(): string[];
  /** Pairs of switches that disagree, said in words; never a value. */
  contradictions(): string[];
  defaultInstanceId(): string | undefined;
}

export type SelfFinding = {
  status: "ok" | "problem";
  /** Plain sentences: what was found. Never a secret. */
  lines: string[];
  /** What the person does about a problem, with the place in the app. */
  instruction?: string;
};

export interface SelfCheck {
  id: string;
  title: string;
  /** "server": the whole install, only in the owner's own conversation. "own": narrowed to the viewer's own things. */
  scope: "server" | "own";
  look(facts: SelfDoctorFacts, viewer: Viewer): SelfFinding | Promise<SelfFinding>;
}

const GB = 1024 ** 3;
export const LOW_DISK_BYTES = 2 * GB;
export const LOW_DISK_SHARE = 0.05;
const STALE_PLACE_MS = 6 * 60 * 60_000;
const REASON_MAX = 200;

/** A reason as an engine gave it, cut short, with anything shaped like a key or token taken out. */
export function plainReason(reason: string): string {
  return reason
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AIza|ya29)[-_.A-Za-z0-9]{8,}/g, "[hidden]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[hidden]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, REASON_MAX);
}

const ago = (ms: number) => {
  const hours = Math.round(ms / 3_600_000);
  return hours < 1 ? "less than an hour ago" : hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"} ago` : `${Math.round(hours / 24)} days ago`;
};

/** `owner`: an engine's own reason can carry this machine's paths (its program's location), so only the owner hears it. */
/** Ready as Settings' provider card counts it: running, and not signed out. */
const ready = (engine: SelfEngine) => engine.state === "available" && engine.signedIn !== false;
const signedOut = (engine: SelfEngine) => engine.state === "available" && engine.signedIn === false;

function engineLine(engine: SelfEngine, owner: boolean): string {
  if (ready(engine)) return `${engine.name}: ready${engine.signedIn === true ? ", signed in" : ""}.`;
  if (engine.installing) return `${engine.name}: being installed right now.`;
  if (engine.busy) return `${engine.name}: its status check did not finish; it is checked again.`;
  if (engine.missing) return `${engine.name}: not installed.`;
  if (!owner) return `${engine.name}: can't run right now; the owner of this server can see why in Settings.`;
  if (engine.hint) return `${engine.name}: ${engine.hint.why}. To fix: ${engine.hint.connect}.`;
  return `${engine.name}: can't run${engine.reason ? `: ${plainReason(engine.reason)}` : "."}${engine.signedIn === false ? " Not signed in." : ""}`;
}

const enginesCheck: SelfCheck = {
  id: "engines", title: "AI engines", scope: "own",
  look(facts, viewer) {
    const bots = viewer.owner ? facts.bots() : facts.bots().filter((bot) => bot.id === viewer.botId);
    const used = new Set(bots.map((bot) => bot.runsOn ?? bot.instanceId).filter(Boolean));
    const all = facts.engines();
    const engines = viewer.owner ? all : all.filter((engine) => used.has(engine.id));
    if (!engines.length) {
      return viewer.owner
        ? { status: "problem", lines: ["No AI engine is set up."], instruction: `Connect one in ${placePath("providers")}.` }
        : { status: "problem", lines: ["This bot's engine is not set up any more."], instruction: "Pick another model for this bot in its settings." };
    }
    const down = engines.filter((engine) => !ready(engine) && !engine.busy && (used.has(engine.id) || signedOut(engine)));
    const none = viewer.owner && !engines.some(ready) && engines.some((engine) => !engine.busy);
    const said = engines.filter((engine) => used.has(engine.id) || ready(engine) || signedOut(engine));
    const unused = engines.length - said.length;
    return {
      status: down.length || none ? "problem" : "ok",
      lines: [...said.map((engine) => engineLine(engine, viewer.owner)), ...(unused ? [`${unused} other engine${unused === 1 ? " is" : "s are"} not set up; no bot uses ${unused === 1 ? "it" : "them"}.`] : [])],
      ...(down.length || none ? { instruction: `Open the engine in ${placePath("providers")}: its card says how to install it or sign in.` } : {}),
    };
  },
};

const versionCheck: SelfCheck = {
  id: "version", title: "Version", scope: "own",
  async look(facts) {
    const found = await facts.latest().catch(() => null);
    if (!found?.latest) return { status: "ok", lines: [`This is OpenMausBot ${facts.version}. Whether a newer one is out could not be checked here; the app checks for updates itself.`] };
    if (!found.available) {
      return { status: "ok", lines: [found.latest === facts.version || !isNewerVersion(facts.version, found.latest)
        ? `This is OpenMausBot ${facts.version}, the newest.`
        : `This is OpenMausBot ${facts.version}, newer than the last release this install follows (${found.latest}).`] };
    }
    return {
      status: "problem",
      lines: [`This is OpenMausBot ${facts.version}; ${found.latest} is out.`],
      instruction: found.command ? `Update with \`${found.command}\`, or from ${placePath("page:app")}.` : `Update from ${placePath("page:app")}.`,
    };
  },
};

const computersCheck: SelfCheck = {
  id: "computers", title: "Linked computers", scope: "own",
  look(facts) {
    const computers = facts.computers().filter((computer) => computer.lent);
    if (!computers.length) return { status: "ok", lines: ["No linked computers."] };
    const now = facts.now();
    const offline = computers.filter((computer) => !computer.online);
    return {
      status: offline.length ? "problem" : "ok",
      lines: computers.map((computer) => computer.online
        ? `${computer.name}: connected.`
        : `${computer.name}: not connected${computer.lastSeenAt ? `, last seen ${ago(now - computer.lastSeenAt)}` : ""}.`),
      ...(offline.length ? { instruction: `Open OpenMausBot on that computer and check it is awake and online; ${placePath("page:devices")} shows its link.` } : {}),
    };
  },
};

const placesCheck: SelfCheck = {
  id: "places", title: "Other places", scope: "server",
  look(facts) {
    const places = facts.places();
    if (!places.length) return { status: "ok", lines: ["The app has listed no other place of this person's."] };
    const now = facts.now();
    const stale = (place: SelfPlace) => place.away === true || place.seen === undefined || now - place.seen > STALE_PLACE_MS;
    return {
      status: places.some(stale) ? "problem" : "ok",
      lines: places.map((place) => place.away
        ? `${place.name} (${place.kind}): the app no longer lists it.`
        : place.seen === undefined ? `${place.name} (${place.kind}): the app could not read it yet.`
          : `${place.name} (${place.kind}): last reached ${ago(now - place.seen)}.`),
      ...(places.some(stale) ? { instruction: `Open the desktop app: it reaches each place again, and ${placePath("page:devices")} shows any that needs signing in again.` } : {}),
    };
  },
};

const diskCheck: SelfCheck = {
  id: "disk", title: "Disk", scope: "server",
  look(facts) {
    const disk = facts.disk();
    if (!disk || disk.total <= 0) return { status: "ok", lines: ["Free space could not be read here."] };
    const low = disk.free < LOW_DISK_BYTES || disk.free / disk.total < LOW_DISK_SHARE;
    const line = `${(disk.free / GB).toFixed(1)} GB free of ${(disk.total / GB).toFixed(0)} GB where the data folder is.`;
    return low
      ? { status: "problem", lines: [line], instruction: `Free some space on that disk (${placePath("page:storage")} shows what uses it): a full disk stops saves, memory and checkpoints.` }
      : { status: "ok", lines: [line] };
  },
};

const dataCheck: SelfCheck = {
  id: "data", title: "Data folder", scope: "server",
  look(facts) {
    const report = facts.data();
    const problems = report.checks.filter((result) => result.status === "problem" || result.status === "failed");
    const atStart = facts.dataAtStart().filter((id) => !report.checks.some((result) => result.id === id));
    const lines = [
      ...problems.map((result) => `${result.title}: ${result.summary}${result.instruction ? ` What to do: ${result.instruction}` : ""}`),
      ...atStart.map((id) => `${id}: a problem was found when this version first started.`),
    ];
    if (!lines.length) return { status: "ok", lines: [`${report.counts.checked} checks of the data folder found nothing wrong.`] };
    return {
      status: "problem", lines,
      ...(problems.some((result) => result.fixable) || atStart.length ? { instruction: "With the app closed, `openmausbot doctor --data --fix` repairs what is safe to; it copies what it changes first." } : {}),
    };
  },
};

const settingsCheck: SelfCheck = {
  id: "settings", title: "Settings that disagree", scope: "own",
  look(facts, viewer) {
    const engines = new Set(facts.engines().map((engine) => engine.id));
    const bots = viewer.owner ? facts.bots() : facts.bots().filter((bot) => bot.id === viewer.botId);
    const lines = [
      ...bots.filter((bot) => bot.instanceId && !engines.has(bot.instanceId)).map((bot) => `${bot.name} is set to an engine that is not set up any more.`),
      ...(viewer.owner ? facts.contradictions() : []),
      ...(viewer.owner && facts.defaultInstanceId() && !engines.has(facts.defaultInstanceId()!) ? ["New bots start on an engine that is not set up any more."] : []),
    ];
    return lines.length
      ? { status: "problem", lines, instruction: viewer.owner ? "Change it in Settings; app_settings find names where." : "Pick another model in this bot's settings." }
      : { status: "ok", lines: ["Nothing disagrees."] };
  },
};

/** In the order they are said. A feature adds its health here as one more check. */
export function selfChecks(): SelfCheck[] {
  return [enginesCheck, versionCheck, computersCheck, placesCheck, diskCheck, dataCheck, settingsCheck];
}

export type SelfReport = { checks: Array<{ id: string; title: string; status: "ok" | "problem" | "failed"; lines: string[]; instruction?: string }>; skipped: string[] };

export async function runSelfDoctor(facts: SelfDoctorFacts, viewer: Viewer, checks: SelfCheck[] = selfChecks()): Promise<SelfReport> {
  const report: SelfReport = { checks: [], skipped: [] };
  for (const check of checks) {
    if (check.scope === "server" && !viewer.owner) {
      report.skipped.push(check.title);
      continue;
    }
    try {
      const found = await check.look(facts, viewer);
      report.checks.push({ id: check.id, title: check.title, status: found.status, lines: found.lines, ...(found.instruction ? { instruction: found.instruction } : {}) });
    } catch (error) {
      report.checks.push({ id: check.id, title: check.title, status: "failed", lines: [`The check itself failed: ${plainReason(error instanceof Error ? error.message : String(error))}`] });
    }
  }
  return report;
}

export function selfReportText(version: string, report: SelfReport): string {
  const problems = report.checks.filter((check) => check.status !== "ok");
  return [
    `Setup check of OpenMausBot ${version}. It only looked: nothing was changed.`,
    ...report.checks.map((check) => [
      `[${check.status}] ${check.title}: ${check.lines.join(" ")}`,
      ...(check.status !== "ok" && check.instruction ? [`  What to do: ${check.instruction}`] : []),
    ].join("\n")),
    ...(report.skipped.length ? [`Not checked here (${report.skipped.join(", ")}): only the owner sees those, in their own conversation.`] : []),
    `${problems.length ? `${problems.length} to look at, most important first, with where to change it; change nothing yourself unless they ask.` : "Nothing wrong found."} Tell the person in plain words, one short line for each check above.`,
  ].join("\n");
}
