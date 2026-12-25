// Model names as people type them: whether the server's list for an engine has one, and the listed names closest to it.
type Rec = Record<string, any>;

/** What to show for an engine: `available` says nothing about a key the provider refused, or a missing sign-in. */
export function engineState(instance: Rec): string {
  const state = String(instance.snapshot?.state ?? "unknown");
  if (state !== "available" || instance.snapshot?.authenticated !== false) return state;
  return instance.access === "api" ? "key refused" : "not signed in";
}

const ready = (instance: Rec | undefined) => instance?.enabled !== false && instance?.snapshot?.state === "available" && instance.snapshot.authenticated !== false;

/** `claudeApi` for `claude`, when only the first can run: a server whose Claude key was saved with --only-claude-api. */
export function readyInstead(instances: readonly Rec[], instanceId: string): "claudeApi" | undefined {
  if (instanceId !== "claude") return undefined;
  const named = (id: string) => instances.find((item) => item.instanceId === id);
  return !ready(named("claude")) && ready(named("claudeApi")) ? "claudeApi" : undefined;
}

export function modelIds(instance: Rec | undefined): string[] {
  const options: unknown = instance?.models?.options;
  return Array.isArray(options) ? options.map((option: Rec) => option?.id).filter((id): id is string => typeof id === "string" && id !== "") : [];
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** Up to three listed names close to `typed`, the closest first. */
export function closeNames(typed: string, names: readonly string[]): string[] {
  const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = plain(typed);
  if (!wanted) return [];
  return names.map((name) => ({ name, far: distance(wanted, plain(name)), within: plain(name).includes(wanted) || wanted.includes(plain(name)) }))
    .filter(({ far, within }) => within || far <= Math.max(2, Math.floor(wanted.length / 4)))
    .sort((a, b) => a.far - b.far).slice(0, 3).map(({ name }) => name);
}

/** A warning when `model` is not in the list this server has for the engine; null when it is, or when there is no list. */
export function unlistedModel(instance: Rec | undefined, model: string): string | null {
  const ids = modelIds(instance);
  if (!instance || !ids.length || ids.includes(model)) return null;
  const close = closeNames(model, ids);
  return `${model} is not in this server's list of ${instance.instanceId} models. ${close.length ? `Did you mean ${close.join(" or ")}? ` : ""}`
    + `If the name is wrong, the bot can't answer: openmausbot models ${instance.instanceId}`;
}
