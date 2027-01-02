export const harnesses = ["codex", "prime-agent", "grok", "grok-build", "agy", "claude"] as const;
export const states = ["native", "emulated", "unsupported", "unkept"] as const;
export const permissions = ["deny", "ask", "allow"] as const;
export type Permission = typeof permissions[number];

export const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export const names = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(text) && new Set(v).size === v.length;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const positive = (v: unknown): v is number => count(v) && v > 0;
const nullable = <T>(test: (v: unknown) => v is T) => (v: unknown): v is T | null => v === null || test(v);
const oneOf = <const T extends string[]>(...set: T) => (v: unknown): v is T[number] =>
  typeof v === "string" && set.includes(v);
const permission = oneOf(...permissions);
const child = { gen: positive, id: text, session: text, call: text };
const terminal = oneOf("completed", "failed", "cancelled");
const shapes = {
  mount: { gen: positive, eager: names, lazy: names },
  startup: { gen: positive, server: text, status: oneOf("starting", "ready", "failed", "cancelled", "timeout", "settled") },
  poll: { gen: positive, server: text, http: positive, csrf: bool, namedReady: nullable(text), accepted: bool },
  call: { gen: positive, server: text },
  probe: { gen: positive, at: count, ttl: positive },
  complete: { gen: positive, at: count, outcome: oneOf("ok", "timeout", "failed") },
  health: { gen: positive, at: count, healthy: bool },
  failure: { cause: oneOf("401", "csrf401", "429", "excluded", "exit"), kind: oneOf("auth", "readiness", "rate", "quota", "crash") },
  prompt: { gen: positive },
  sent: { gen: positive, cancelled: bool },
  stop: { gen: positive },
  toolStart: { gen: positive, id: text },
  toolEnd: { gen: positive, id: text, status: oneOf("completed", "failed", "cancelled", "declined", "rejected"), ok: bool },
  settle: { gen: positive, status: terminal },
  request: { gen: positive, id: text },
  decision: { gen: positive, id: text, by: oneOf("user", "auto"), result: oneOf("allow", "deny") },
  askMode: { state: oneOf(...states), mediated: bool, advertised: bool, refused: bool, surfaced: bool },
  marker: { gen: positive, id: text, created: bool },
  projection: {
    id: text, command: nullable(text), summary: nullable(text), supplied: nullable(text),
    displaySummary: nullable(text), provenance: nullable(oneOf("host", "harness")),
  },
  deliver: { channel: oneOf("bus", "sse", "patch"), canary: text, payload: record },
  preview: { raw: text, canary: text, limit: positive, preview: text },
  spawn: child,
  frame: { ...child, explicit: bool },
  childEnd: { ...child, status: terminal },
  reap: { ...child, remaining: count },
  skill: {
    source: oneOf("workspace", "linked-folder"), enabled: bool, scoped: bool, linked: bool, selected: bool,
    reviewed: bool, warnings: bool, override: bool, pinned: text, observed: nullable(text),
  },
  switches: { source: oneOf("native", "library"), state: oneOf("missing", "valid", "corrupt"), enabled: bool, surfaced: bool },
  hook: { source: oneOf("host", "claude"), host: permission, sandbox: bool, vote: nullable(permission), result: permission },
  recover: {
    burst: text, seq: count, phase: oneOf("cancelled", "running", "merging", "done"),
    status: oneOf("running", "queued", "done", "failed", "cancelled"), restarted: bool,
  },
};

type Fields<S> = { [K in keyof S]: S[K] extends (v: unknown) => v is infer V ? V : never };
export type Observation = {
  [Op in keyof typeof shapes]: { op: Op } & Fields<typeof shapes[Op]>
}[keyof typeof shapes];

export function isObservation(row: unknown): row is Observation {
  if (!record(row) || !text(row.op) || !Object.hasOwn(shapes, row.op)) return false;
  const fields = Object.entries(shapes[row.op as keyof typeof shapes]);
  return Object.keys(row).length === fields.length + 1 && fields.every(([key, valid]) => valid(row[key]));
}
