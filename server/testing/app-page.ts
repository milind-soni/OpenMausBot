/** Loaded by path: the server's TypeScript settings do not read the app's. */
const app = (path: string): Promise<any> => import(new URL(path, import.meta.url).href);

/** The app's list of bots, given what the server sends in the order it comes in. `olderCopies: false` leaves out the rule
 * that an answer never undoes what a newer frame said. */
export async function openAppPage({ olderCopies = true } = {}) {
  const [{ initialState, reducer }, { keepNewer }] = await Promise.all([app("../../src/state/store.tsx"), app("../../src/state/older-copies.ts")]);
  const reduce = olderCopies ? keepNewer(reducer, (bot: unknown) => bot) : reducer;
  let state = initialState;
  const take = (action: object) => { state = reduce(state, action); };
  return {
    /** The answer of `GET /api/bots`. */
    list: ({ cursor, bots }: any) => take({ type: "hydrate", asOf: cursor, bots, groups: [], computerControl: {} }),
    /** The answer that opens a conversation. */
    opened: ({ bot }: any) => take({ type: "taskSwitched", bot }),
    /** The answer of a changed setting. */
    changed: ({ bot }: any) => take({ type: "botPatched", bot }),
    frame({ bot, tasksPartial, asOf }: any) { take({ type: "botPatched", bot, ...(tasksPartial ? { tasksPartial } : {}), frame: { asOf, bot } }); },
    bot: (id: string) => state.bots.find((bot: any) => bot.id === id),
  };
}
