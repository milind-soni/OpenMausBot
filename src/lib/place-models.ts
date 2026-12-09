// The models a bot of another place can be given, for the model button of one opened in place here. This computer's
// server reads them from the place and hands back names only (server/places/place-models.ts): the place's engines are
// never this computer's, even where both have one with the same id. So on this page each of the place's engines goes by
// its id with the place's key in front, the way its bots and conversations do (shared/place-ids.ts): nothing this page
// knows about its own engines (usage, limits, accounts, favourites) is ever found for one of the place's.
import { useEffect, useSyncExternalStore } from "react";
import { CLOUD_PLACE, placeKeyOf, placeModelsPath, type PlaceKey } from "../../shared/place-ids";
import { api } from "@/state/api";
import { t } from "./i18n";
import type { InstanceInfo, ModelSelection } from "@/state/store";

/** The place's engine as this page names it, and back as the place knows it. */
export const placedEngineId = (place: PlaceKey, id: string): string => (id ? `${place}:${id}` : id);
export const ownEngineId = (place: PlaceKey, id: string): string => (id.startsWith(`${place}:`) ? id.slice(place.length + 1) : id);
export const placedSelection = (place: PlaceKey, selection: ModelSelection): ModelSelection => ({ ...selection, instanceId: placedEngineId(place, selection.instanceId) });
export const ownSelection = (place: PlaceKey, selection: ModelSelection): ModelSelection => ({ ...selection, instanceId: ownEngineId(place, selection.instanceId) });

/** The place a bot opened in place lives on: what its icon and its name are drawn from. An own server is named by the
 * person; one this page has no name for is a server. */
export function placeOfBot(botId: string, name?: string | null): { key: PlaceKey; kind: "my-cloud" | "own-server"; title: string } | null {
  const key = placeKeyOf(botId);
  if (!key) return null;
  return key === CLOUD_PLACE ? { key, kind: "my-cloud", title: t("cloudSetup.myCloud") } : { key, kind: "own-server", title: name || t("native.menu.server") };
}

/** Each place's engines as last read; absent while unknown, asleep, out of reach or from before this. */
const known = new Map<PlaceKey, readonly InstanceInfo[]>();
const reading = new Map<PlaceKey, Promise<void>>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const set = (place: PlaceKey, engines: readonly InstanceInfo[] | null) => {
  if (engines?.length) known.set(place, engines);
  else if (!known.delete(place)) return;
  for (const listener of listeners) listener();
};

const engine = (value: unknown): value is InstanceInfo => {
  const candidate = value as Partial<InstanceInfo> | null;
  return typeof candidate?.instanceId === "string" && typeof candidate.driverKind === "string" && typeof candidate.displayName === "string"
    && candidate.snapshot?.state === "available" && Array.isArray(candidate.models?.options) && candidate.models.options.length > 0;
};

/** Reads the place's models, as background work: looking at a list never wakes a sleeping place (a pick does). A
 * failure leaves the place with none, and its bots with their plain model pill; with `keep`, a list already shown
 * stays (the menu is open on it: the place fell asleep since, and a pick wakes it). */
export function readPlaceModels(place: PlaceKey, options: { keep?: boolean } = {}): Promise<void> {
  const running = reading.get(place);
  if (running) return running;
  const read = api<{ instances?: unknown }>(placeModelsPath(place), { background: true })
    .then((answer) => {
      const engines = Array.isArray(answer?.instances) ? answer.instances.filter(engine) : [];
      if (engines.length || !options.keep) set(place, engines.map((entry) => ({ ...entry, instanceId: placedEngineId(place, entry.instanceId) })));
    }, () => { if (!options.keep) set(place, null); })
    .finally(() => { reading.delete(place); });
  reading.set(place, read);
  return read;
}

/** The place's engines, read when the conversation opens and again each time a turn of it ends (a send is what wakes a
 * sleeping place; mid-turn it may still be waking). Null while there are none to offer. */
export function usePlaceModels(place: PlaceKey | null, conversation: string, busy: boolean): readonly InstanceInfo[] | null {
  useEffect(() => { if (place && !busy) void readPlaceModels(place); }, [place, conversation, busy]);
  return useSyncExternalStore(subscribe, () => (place ? known.get(place) ?? null : null), () => null);
}

export function resetPlaceModelsForTest(): void {
  known.clear();
  reading.clear();
}
