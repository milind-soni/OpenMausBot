import type { BotActivity } from "../shared/wire.ts";
import { ACTIVITY_BUSY, type RoomActivities } from "./room-activities.ts";
import type { BotRecord, StoreChange } from "./store.ts";

interface Bots {
  bots: readonly Pick<BotRecord, "id" | "tasks">[];
  roomActivities: Pick<RoomActivities, "activities">;
}

const works = (activity: BotActivity | undefined) => activity !== undefined && ACTIVITY_BUSY.has(activity) && activity !== "waiting-on-you";

/** Whether any of this place's own bots has a turn being set up or running, in a conversation or a room. A turn that waits
 * on a person, and a message or run still in a queue, do not count: either can stay open for days. */
export function botsWorking({ bots, roomActivities }: Bots): boolean {
  return bots.some((bot) => bot.tasks?.some((task) => task.busy === true && works(task.activity)) || roomActivities.activities(bot.id).some(works));
}

/** Posted to the desktop app, which then asks `GET /api/routines/wake`. */
export interface WorkChanged { type: "openmausbot:work-changed" }

/** Posts when the first bot starts working and when the last one stops. */
export function tellWorkChanges(store: Bots & { onChange(listener: (change: StoreChange) => void): () => void }, post: (message: WorkChanged) => void): () => void {
  let told = false;
  let looking: NodeJS.Immediate | null = null;
  const look = () => {
    looking = null;
    const working = botsWorking(store);
    if (working === told) return;
    told = working;
    post({ type: "openmausbot:work-changed" });
  };
  const stop = store.onChange((change) => {
    if (change.type === "bot" || change.type === "bot.deleted") looking ??= setImmediate(look);
  });
  return () => {
    stop();
    if (looking) clearImmediate(looking);
  };
}
