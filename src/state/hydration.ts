import type { ServerFrame } from "../../shared/wire";

/** Live frames held while a snapshot loads; past it they are dropped for a newer snapshot. */
export const HELD_FRAMES_MAX = 10_000;
const KEPT_FRAMES_PER_KIND_MAX = 1_000;

/** Frames whose effect no snapshot restores. */
const ONLY_LIVE: ReadonlySet<string> = new Set<ServerFrame["kind"]>(["notify", "theme", "window-pref", "apps-catalog"]);

/** Loads snapshots one at a time and holds the live frames that come in meanwhile, to apply them on top. */
export function createHydration<Frame extends { kind: string }>(options: {
  alive: () => boolean;
  load: () => Promise<boolean>;
  loaded: () => void;
  enqueue: (frame: Frame, now?: boolean) => void;
  flush: () => void;
}) {
  const { alive, load, loaded, enqueue, flush } = options;
  let hydrated = false;
  let running: Promise<boolean> | null = null;
  let loadAgain = false;
  let held: Frame[] = [];
  const forgetHeld = () => {
    const room = new Map([...ONLY_LIVE].map((kind) => [kind, KEPT_FRAMES_PER_KIND_MAX]));
    held = held.toReversed().filter(({ kind }) => {
      const left = room.get(kind) ?? 0;
      room.set(kind, left - 1);
      return left > 0;
    }).toReversed();
  };

  const run = async (): Promise<boolean> => {
    let ok = false;
    do {
      loadAgain = false;
      ok = await load();
    } while (alive() && loadAgain);
    if (!alive() || !ok) return false;
    loaded();
    hydrated = true;
    for (const frame of held.splice(0)) enqueue(frame);
    flush();
    return true;
  };

  return {
    /** Resolves true once a snapshot asked for no earlier than this call is applied. */
    hydrate(): Promise<boolean> {
      if (running) {
        loadAgain = true;
        return running;
      }
      hydrated = false;
      running = run().finally(() => { running = null; });
      return running;
    },
    receive(frame: Frame, now: boolean): void {
      if (hydrated) return enqueue(frame, now);
      if (held.length >= HELD_FRAMES_MAX) {
        forgetHeld();
        loadAgain = true;
      }
      held.push(frame);
    },
    /** Drops the held frames that the next snapshot makes up for. */
    forgetHeld,
  };
}
