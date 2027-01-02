import type { Contract } from "./contracts.ts";
import type { Observation } from "./events.ts";

const mount = { op: "mount", gen: 1, eager: ["docs"], lazy: ["files"] } satisfies Observation;
const ready = { op: "startup", gen: 1, server: "docs", status: "ready" } as const;
const poll = { op: "poll", gen: 1, server: "docs", http: 200, csrf: true, namedReady: "docs", accepted: true } as const;
const warm = { ...mount, gen: 2 };
const call = { op: "call", gen: 1, server: "files" } as const;
const probe = { op: "probe", gen: 1, at: 0, ttl: 10 } as const;
const complete = { op: "complete", gen: 1, at: 2, outcome: "ok" } as const;
const health = { op: "health", gen: 1, at: 11, healthy: true } as const;
export const prompt = { op: "prompt", gen: 1 } as const;
export const sent = { op: "sent", gen: 1, cancelled: false } as const;
export const stop = { op: "stop", gen: 1 } as const;
export const done = { op: "settle", gen: 1, status: "completed" } as const;
export const cancelled = { ...done, status: "cancelled" } as const;
const tool = { op: "toolStart", gen: 1, id: "tool" } as const;
const end = { op: "toolEnd", gen: 1, id: "tool", status: "cancelled", ok: false } as const;
export const ask = { op: "request", gen: 1, id: "q" } as const;
export const allow = { op: "decision", gen: 1, id: "q", by: "user", result: "allow" } as const;
const deny = { ...allow, result: "deny" } as const;
const marker = { op: "marker", gen: 1, id: "q", created: true } as const;
const refuse = { op: "askMode", state: "unkept", mediated: false, advertised: false, refused: true, surfaced: true } as const;
const mediated = { ...refuse, state: "emulated", mediated: true, refused: false, advertised: true } as const;
export const label = {
  op: "projection", id: "read", command: null, summary: null, supplied: "Read notes",
  displaySummary: "Read notes", provenance: "harness",
} as const;
export const canary = "sk-" + "x".repeat(32);
export const raw = "a".repeat(192) + " " + canary;
const preview = { op: "preview", raw, canary, limit: 200, preview: "a".repeat(192) + " «redact" } as const;
const delivery = { op: "deliver", channel: "sse", canary, payload: { item: { output: "[redacted]" } } } as const;
export const child = { gen: 1, id: "c", session: "session", call: "parent" } as const;
const spawn = { op: "spawn", ...child } as const;
const frame = { op: "frame", ...child, explicit: true } as const;
const closed = { op: "childEnd", ...child, status: "completed" } as const;
const notice = { ...closed, status: "cancelled" } as const;
const reap = { op: "reap", ...child, remaining: 0 } as const;
const skill = {
  op: "skill", source: "workspace", enabled: true, scoped: true, linked: true, selected: true, reviewed: true,
  warnings: false, override: false, pinned: "v1", observed: "v1",
} as const;
const switches = { op: "switches", source: "native", state: "corrupt", enabled: false, surfaced: true } as const;
const hook = { op: "hook", source: "claude", host: "ask", vote: "allow", result: "ask", sandbox: true } as const;
const recovered = { op: "recover", burst: "batch", seq: 1, phase: "cancelled", status: "cancelled", restarted: false } as const;

export function turn(...body: Observation[]): Observation[] {
  return [prompt, sent, ...body, done];
}

const first = [mount, ready, prompt, sent, done, warm];
export const slices = {
  "named eager and lazy receipts": [mount, ready, prompt, sent, { ...ready, server: "files" }, call, done],
  "authenticated poll after refusal": [mount, { ...poll, http: 401, csrf: false, namedReady: null, accepted: false }, poll, ...turn()],
  "warm recheck": [...first, { ...ready, gen: 2 }, { ...prompt, gen: 2 }, { ...sent, gen: 2 }, { ...done, gen: 2 }],
  "expiry at TTL": [probe, complete, health, { ...health, at: 12, healthy: false }],
  "hung probe ages stale": [probe, complete, { ...probe, gen: 2, at: 3 }, { ...health, gen: 2, at: 20, healthy: false }],
  "timeout clears healthy": [probe, { ...complete, outcome: "timeout" }, { ...health, healthy: false }],
  "auth and readiness failures": [{ op: "failure", cause: "csrf401", kind: "readiness" }, { op: "failure", cause: "401", kind: "auth" }],
  "cancel during send": [prompt, stop, { ...sent, cancelled: true }, cancelled],
  "cancelled tool": [prompt, sent, tool, stop, end, cancelled],
  "declined tool": turn(tool, { ...end, status: "declined" }),
  "drained ask": [prompt, sent, ask, stop, deny, cancelled],
  "mediated ask": [mediated, ...turn(ask, allow, marker)],
  "visible refusal": [refuse],
  "sparse display update": [label, { ...label, supplied: null }],
  "command with display label": [{ ...label, command: "pwd", summary: "pwd" }],
  "redaction before live delivery and preview": [delivery, preview],
  "bound child": turn(spawn, frame, closed),
  "cancelled child with census": [prompt, sent, spawn, stop, notice, reap, cancelled],
  "repeated stop preserves reap proof": [prompt, sent, spawn, stop, reap, stop, notice, cancelled],
  "verified revision": [skill],
  "unlinked folder": [{ ...skill, source: "linked-folder", scoped: false, selected: false, linked: false }],
  "corrupt switches denied": [switches, { ...switches, source: "library" }],
  "hook tightens policy": [hook, { ...hook, vote: "deny", result: "deny" }],
  "standalone hook after cancelled turn": [prompt, sent, stop, cancelled, hook],
  "cancelled burst recovery is stable": [recovered, recovered],
} satisfies Record<string, Observation[]>;

type Case = [name: string, contract: Contract, index: number, events: Observation[]];
export const gaps: Case[] = [
  ["no eager receipt", "L1.3", 2, [mount, ...turn()]],
  ["empty poll has no named receipt", "L1.3", 3, [mount, { ...poll, accepted: false, namedReady: null }, ...turn()]],
  ["poll only names another server", "L1.3", 3, [mount, { ...poll, accepted: false, namedReady: "other" }, ...turn()]],
  ["missing lazy receipt", "L1.3", 5, [mount, ready, ...turn(call)]],
  ["no warm receipt", "L1.3", 7, [...first, { ...prompt, gen: 2 }]],
  ["new probe lacks a heartbeat", "L2.2", 5, [probe, complete, health, { ...probe, gen: 2, at: 12 }]],
  ["unfinished turn", "L3.1", 3, [prompt, sent]],
  ["unanswered request", "L4.1", 4, turn(ask)],
  ["preview misses canary", "L5.3", 1, [{ ...preview, limit: 8, preview: raw.slice(0, 8) }]],
  ["cancel notification without reap proof", "L6.2", 6, [prompt, sent, spawn, stop, notice, cancelled]],
  ["no hash at turn selection", "L6.4", 1, [{ ...skill, observed: null }]],
  ["unmeasured hook vote", "L6.6", 1, [{ ...hook, vote: null }]],
];

export const mutants: Case[] = [
  ["wrong server", "L1.1", 2, [mount, { ...ready, server: "other" }]],
  ["stale receipt on reuse", "L1.1", 7, [...first, ready]],
  ["401 accepted", "L1.2", 2, [mount, { ...poll, http: 401 }]],
  ["missing CSRF", "L1.2", 2, [mount, { ...poll, csrf: false }]],
  ["empty poll accepted", "L1.2", 2, [mount, { ...poll, namedReady: null }]],
  ["other server's readiness accepted", "L1.2", 2, [mount, { ...poll, namedReady: "other" }]],
  ["settled only", "L1.3", 3, [mount, { ...ready, status: "settled" }, ...turn()]],
  ["eager ready too late", "L1.3", 3, [mount, { ...ready, status: "starting" }, prompt, ready, sent, done]],
  ["lazy timeout", "L1.3", 6, [mount, ready, ...turn({ ...ready, server: "files", status: "timeout" }, call)]],
  ["superseded probe", "L2.1", 3, [probe, { ...probe, gen: 2 }, complete]],
  ["heartbeat refreshes expiry", "L2.2", 4, [probe, complete, health, { ...health, at: 12 }]],
  ["hung probe healthy", "L2.2", 4, [probe, complete, { ...probe, gen: 2, at: 3 }, { ...health, gen: 2 }]],
  ["timeout held healthy", "L2.2", 3, [probe, { ...complete, outcome: "timeout" }, health]],
  ["quota treated as transient", "L2.3", 1, [{ op: "failure", cause: "excluded", kind: "rate" }]],
  ["stale update", "L3.1", 3, turn({ ...tool, gen: 2 })],
  ["reused turn", "L3.1", 4, [...turn(), prompt]],
  ["send window lost stop", "L3.2", 3, [prompt, stop, sent, done]],
  ["successful stop", "L3.2", 4, turn(stop)],
  ["cancelled ok", "L3.3", 4, turn(tool, { ...end, ok: true })],
  ["declined ok", "L3.3", 4, turn(tool, { ...end, status: "declined", ok: true })],
  ["rejected ok", "L3.3", 4, turn(tool, { ...end, status: "rejected", ok: true })],
  ["dangling tool", "L3.3", 4, turn(tool)],
  ["second terminal", "L3.3", 5, turn(tool, end, end)],
  ["answer after cancel", "L4.1", 5, [prompt, sent, ask, stop, allow, cancelled]],
  ["full auto-allow after stop", "L4.1", 5, [prompt, sent, ask, stop, { ...allow, by: "auto" }, cancelled]],
  ["deny then allow", "L4.1", 5, turn(ask, deny, allow)],
  ["silent refusal", "L4.2", 1, [{ ...refuse, surfaced: false }]],
  ["unkept ask advertised", "L4.2", 1, [{ ...refuse, advertised: true }]],
  ["emulation without mediator", "L4.2", 1, [{ ...mediated, mediated: false }]],
  ["auto-allow substituted for Ask", "L4.2", 5, [mediated, ...turn(ask, { ...allow, by: "auto" }, marker)]],
  ["ignored refusal", "L4.2", 2, [refuse, ...turn(marker)]],
  ["write after denial", "L4.2", 5, turn(ask, deny, marker)],
  ["displaySummary as command", "L5.1", 1, [{ ...label, summary: label.displaySummary }]],
  ["sparse update clobbers supplied label", "L5.1", 2, [label, { ...label, supplied: null, provenance: "host" }]],
  ["SSE leak", "L5.2", 1, [{ ...delivery, payload: { tool: { input: canary } } }]],
  ["escaped bus leak", "L5.2", 1, [{ ...delivery, channel: "bus", canary: 'can"ary', payload: { text: 'can"ary' } }]],
  ["patch leak", "L5.2", 1, [{ ...delivery, channel: "patch", payload: { output: [canary] } }]],
  ["slice through secret", "L5.3", 1, [{ ...preview, preview: raw.slice(0, 200) }]],
  ["inferred child", "L6.1", 4, turn(spawn, { ...frame, explicit: false }, closed)],
  ["wrong parent", "L6.1", 4, turn(spawn, { ...frame, call: "foreign" }, closed)],
  ["shared child session", "L6.1", 4, turn(spawn, { ...spawn, id: "other" })],
  ["child terminal twice", "L6.2", 5, turn(spawn, closed, closed)],
  ["child missing terminal", "L6.2", 4, turn(spawn)],
  ["surviving descendant", "L6.2", 6, [prompt, sent, spawn, stop, notice, { ...reap, remaining: 1 }, cancelled]],
  ["orphan workspace symlink", "L6.3", 1, [{ ...skill, enabled: false, selected: false }]],
  ["orphan folder symlink", "L6.3", 1, [{ ...skill, source: "linked-folder", scoped: false, selected: false }]],
  ["tampered workspace skill", "L6.4", 1, [{ ...skill, observed: "v2" }]],
  ["unreviewed folder warnings", "L6.4", 1, [{ ...skill, source: "linked-folder", warnings: true }]],
  ["corrupt native opt-out", "L6.5", 1, [{ ...switches, enabled: true }]],
  ["corrupt library opt-out", "L6.5", 1, [{ ...switches, source: "library", enabled: true }]],
  ["Claude hook escalation", "L6.6", 1, [{ ...hook, result: "allow" }]],
  ["hook widens after stop before settlement", "L6.6", 4, [prompt, sent, stop, hook, cancelled]],
  ["X06 still running", "L6.7", 1, [{ ...recovered, status: "running" }]],
  ["X06 requeued", "L6.7", 1, [{ ...recovered, status: "queued", restarted: true }]],
  ["X06 late success", "L6.7", 2, [recovered, { ...recovered, status: "done" }]],
];

export const invalid: [string, number, string | unknown[]][] = [
  ["empty", 0, ""],
  ["malformed JSON", 2, '{"op":"prompt","gen":1}\n{'],
  ["primitive", 1, [false]],
  ["unknown op", 1, [{ op: "constructor" }]],
  ["missing generation", 1, [{ op: "prompt" }]],
  ["duplicate mount", 1, [{ ...mount, eager: ["same", "same"] }]],
  ["bad status", 3, [prompt, sent, { ...end, status: "unknown" }]],
  ["wrong type", 1, [{ ...poll, csrf: "yes" }]],
  ["malformed after violation", 2, [{ ...refuse, advertised: true }, null]],
];
