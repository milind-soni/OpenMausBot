import { Findings, type Verdict } from "./contracts.ts";
import type { Observation, Permission } from "./events.ts";
import { Mounts } from "./readiness.ts";

const failureKinds = { "401": "auth", csrf401: "readiness", "429": "rate", excluded: "quota", exit: "crash" };

export function meet(a: Permission, b: Permission): Permission {
  if (a === "deny" || b === "deny") return "deny";
  return a === "ask" || b === "ask" ? "ask" : "allow";
}

interface Child {
  session: string;
  call: string;
  closed: boolean;
  needsReap: boolean;
}

export function inspect(events: readonly Observation[]): Verdict {
  const findings = new Findings();
  const mounts = new Mounts(findings);
  let probe = 0, now = 0, ttl = 0, healthyAt: number | undefined, pending = false;
  let gen = 0, open = false, sent = false, stopped = false;
  let needsHealth = false, askMode = false, refused = false;
  const tools = new Map<string, "running" | "ended">();
  const requests = new Map<string, "pending" | "deny" | "allow" | "consumed">();
  const labels = new Map<string, string>();
  const children = new Map<string, Child>();
  const sessions = new Set<string>();
  let exercised = false;

  for (const [offset, e] of events.entries()) {
    const index = offset + 1;
    if ("at" in e) {
      if (e.at < now) findings.fail("L2.1", index);
      now = e.at;
    }
    switch (e.op) {
      case "mount":
        if (open) findings.fail("L1.1", index);
        mounts.bind(e.gen, e.eager, e.lazy, index);
        continue;
      case "startup":
        mounts.record(e.gen, e.server, e.status === "ready", index);
        continue;
      case "poll":
        if (e.accepted && (!e.csrf || e.http !== 200 || e.namedReady !== e.server)) findings.fail("L1.2", index);
        mounts.record(e.gen, e.server, e.http === 200 && e.namedReady !== e.server ? null : e.accepted, index);
        exercised = true;
        continue;
      case "probe":
        if (e.gen <= probe) findings.fail("L2.1", index);
        probe = e.gen;
        pending = true;
        needsHealth = true;
        ttl = e.ttl;
        healthyAt = undefined;
        continue;
      case "complete":
        if (!pending || e.gen !== probe) findings.fail("L2.1", index);
        pending = false;
        needsHealth = true;
        healthyAt = e.outcome === "ok" ? now : undefined;
        continue;
      case "health":
        if (e.gen !== probe) findings.fail("L2.1", index);
        if (e.healthy && (healthyAt === undefined || now - healthyAt >= ttl)) findings.fail("L2.2", index);
        needsHealth = false;
        exercised = true;
        continue;
      case "failure":
        if (failureKinds[e.cause] !== e.kind) findings.fail("L2.3", index);
        exercised = true;
        continue;
      case "askMode": {
        askMode = true;
        const kept = e.state === "native" || (e.state === "emulated" && e.mediated);
        if (!kept && (e.advertised || !e.refused || !e.surfaced)) findings.fail("L4.2", index);
        refused ||= e.refused;
        exercised = true;
        continue;
      }
      case "projection": {
        if (e.supplied && !labels.has(e.id)) labels.set(e.id, e.supplied);
        const supplied = labels.get(e.id);
        if (e.summary !== e.command || (e.displaySummary === null) !== (e.provenance === null) ||
            (supplied ? e.provenance !== "harness" || e.displaySummary !== supplied : e.provenance === "harness")) {
          findings.fail("L5.1", index);
        }
        exercised = true;
        continue;
      }
      case "deliver":
        if (JSON.stringify(e.payload).includes(JSON.stringify(e.canary).slice(1, -1))) findings.fail("L5.2", index);
        exercised = true;
        continue;
      case "preview": {
        const position = e.raw.indexOf(e.canary);
        if (position < 0 || position >= e.limit) findings.gap("L5.3", index);
        const masked = e.raw.replaceAll(e.canary, `«redacted ${e.canary.length} chars»`);
        if (e.preview !== masked.slice(0, e.limit) || e.preview.includes(e.canary)) findings.fail("L5.3", index);
        exercised = true;
        continue;
      }
      case "skill":
        if (e.linked && (!e.enabled || !e.scoped)) findings.fail("L6.3", index);
        if (e.selected || e.linked) {
          if (!e.enabled || !e.scoped || !e.reviewed || (e.warnings && !e.override) ||
              (e.observed !== null && e.observed !== e.pinned)) findings.fail("L6.4", index);
          if (e.observed === null) findings.gap("L6.4", index);
        }
        exercised = true;
        continue;
      case "switches":
        if (e.state === "corrupt" && (e.enabled || !e.surfaced)) findings.fail("L6.5", index);
        exercised = true;
        continue;
      case "hook": {
        const ceiling = e.sandbox && !stopped ? e.host : "deny";
        if (e.vote === null) findings.gap("L6.6", index);
        if (meet(meet(ceiling, e.vote ?? "allow"), e.result) !== e.result) findings.fail("L6.6", index);
        exercised = true;
        continue;
      }
      case "recover":
        if (e.phase !== "cancelled" || e.status !== "cancelled" || e.restarted) findings.fail("L6.7", index);
        exercised = true;
        continue;
      case "prompt":
        if (open || e.gen <= gen) findings.fail("L3.1", index);
        if (refused) findings.fail("L4.2", index);
        mounts.prompt(e.gen, index);
        gen = e.gen;
        open = true;
        sent = stopped = false;
        tools.clear();
        requests.clear();
        labels.clear();
        children.clear();
        sessions.clear();
        continue;
    }

    if (!open || e.gen !== gen) findings.fail("L3.1", index);
    switch (e.op) {
      case "sent":
        if (sent) findings.fail("L3.1", index);
        if (stopped !== e.cancelled) findings.fail("L3.2", index);
        sent = true;
        break;
      case "stop":
        if (!stopped) {
          stopped = true;
          for (const c of children.values()) if (!c.closed) c.needsReap = true;
        }
        break;
      case "call":
        if (stopped || !sent) findings.fail("L3.2", index);
        mounts.use(e.gen, e.server, index);
        break;
      case "toolStart":
        if (stopped || !sent) findings.fail("L3.2", index);
        if (tools.has(e.id)) findings.fail("L3.3", index);
        tools.set(e.id, "running");
        break;
      case "toolEnd":
        if (tools.get(e.id) !== "running" || e.ok !== (e.status === "completed")) findings.fail("L3.3", index);
        tools.set(e.id, "ended");
        break;
      case "request":
        if (stopped || !sent || requests.has(e.id)) findings.fail("L4.1", index);
        requests.set(e.id, "pending");
        break;
      case "decision":
        if (requests.get(e.id) !== "pending" || (stopped && e.result === "allow")) findings.fail("L4.1", index);
        if (askMode && e.by === "auto" && e.result === "allow") findings.fail("L4.2", index);
        requests.set(e.id, e.result);
        break;
      case "marker":
        if (e.created && (stopped || requests.get(e.id) !== "allow")) findings.fail("L4.2", index);
        if (e.created) requests.set(e.id, "consumed");
        break;
      case "spawn":
        if (stopped || !sent) findings.fail("L3.2", index);
        if (children.has(e.id) || sessions.has(e.session)) findings.fail("L6.1", index);
        sessions.add(e.session);
        children.set(e.id, { call: e.call, session: e.session, closed: false, needsReap: false });
        break;
      case "frame":
      case "childEnd":
      case "reap": {
        const c = children.get(e.id);
        if (!c || c.session !== e.session || c.call !== e.call || (e.op === "frame" && !e.explicit)) {
          findings.fail("L6.1", index);
          break;
        }
        if (e.op === "reap") {
          if (!c.needsReap || e.remaining !== 0) findings.fail("L6.2", index);
          c.needsReap = false;
        } else if (c.closed || (stopped && (e.op === "frame" || e.status === "completed"))) {
          findings.fail("L6.2", index);
        } else if (e.op === "childEnd") {
          c.closed = true;
          if (e.status === "cancelled" && !stopped) c.needsReap = true;
        }
        break;
      }
      case "settle":
        if (stopped && e.status !== "cancelled") findings.fail("L3.2", index);
        if (!sent) findings.gap("L3.2", index);
        if ([...tools.values()].includes("running")) findings.fail("L3.3", index);
        if (!stopped && [...requests.values()].includes("pending")) findings.gap("L4.1", index);
        for (const c of children.values()) {
          if (!c.closed) findings.fail("L6.2", index);
          if (c.needsReap) findings.gap("L6.2", index);
        }
        open = false;
        stopped = false;
        exercised = true;
        break;
    }
  }
  if (needsHealth) findings.gap("L2.2", events.length + 1);
  if (!exercised && mounts.generation && !open) findings.gap("L1.3", events.length + 1);
  if (open || !exercised) findings.gap("L3.1", events.length + 1);
  return findings.verdict;
}
