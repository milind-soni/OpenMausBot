type Saved = Awaited<ReturnType<NonNullable<NonNullable<Window["ogb"]>["environments"]>["state"]>>;
/** One place saved on this computer, as Settings reads it. */
export type SavedServer = Saved["environments"][number];
/** How a server saved by hand is doing, as main checks it. */
export type SavedServerStatus = Awaited<ReturnType<NonNullable<NonNullable<NonNullable<Window["ogb"]>["environments"]>["status"]>>>[number];

/** A server the person connected by hand: not This computer, My Cloud, another Cloud of theirs or a team's. */
export const byHand = (entry: SavedServer) => entry.kind !== "local" && Boolean(entry.origin) && !entry.home && !entry.cloud && !("team" in entry && entry.team);
