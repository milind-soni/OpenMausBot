/** Live frames held while a snapshot loads; past it they are dropped for a newer snapshot. */
export const HELD_FRAMES_MAX = 10_000;

/** Loads snapshots one at a time and holds the live frames that come in meanwhile, to apply them on top. */
export function createHydration<Frame>(options: {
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
  const held: Frame[] = [];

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
        held.splice(0);
        loadAgain = true;
      }
      held.push(frame);
    },
    forgetHeld(): void { held.splice(0); },
  };
}
