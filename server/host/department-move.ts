// A department's people see its bots, so moving, archiving or bringing back a bot changes who sees it. An open window is
// told so by the bot's own frame; one that was away then would resume without it, and must load everything again.
import type { VisibleSet } from "../bot-visibility.ts";
import type { CloudTeam } from "../cloud-team.ts";
import { sectionKey, type BotRecord, type Store } from "../store.ts";
import { attempt, createSharingChange, type MemberStream } from "./sharing-change.ts";

export interface DepartmentMoveDeps<Stream extends MemberStream> {
  store: Pick<Store, "bots" | "groups" | "bot" | "onChange">;
  streams: Iterable<Stream>;
  visibleTo(viewer: Stream["viewer"]): VisibleSet;
  forgetVisibility(): void;
  audienceChanged(keep: ReadonlySet<Stream>): void;
}

const placeOf = (bot: BotRecord) => `${bot.hidden === true}:${sectionKey(bot.section)}`;

export function watchDepartmentMoves<Stream extends MemberStream>(deps: DepartmentMoveDeps<Stream>): () => void {
  const { store } = deps;
  const places = new Map(store.bots.map((bot) => [bot.id, placeOf(bot)]));
  const showsWhatItsPersonSees = ({ viewer, seen }: Stream) => {
    const visible = deps.visibleTo(viewer);
    return store.bots.every((bot) => seen.bots.has(bot.id) === visible.bot(bot.id)) && store.groups.every((group) => seen.groups.has(group.id) === visible.group(group.id));
  };
  let waiting = false;
  return store.onChange((change) => {
    if (change.type === "bot.deleted") places.delete(change.botId);
    const bot = change.type === "bot" ? store.bot(change.botId) : undefined;
    if (!bot) return;
    const before = places.get(bot.id), now = placeOf(bot);
    places.set(bot.id, now);
    if (waiting || before === undefined || before === now) return;
    waiting = true;
    // One request can move many bots; their frames have gone out by the time this runs. No request waits for it: an error
    // here would stop the server.
    queueMicrotask(() => {
      waiting = false;
      const keep = attempt(() => {
        deps.forgetVisibility();
        return new Set([...deps.streams].filter((stream) => stream.viewer.kind === "member" && showsWhatItsPersonSees(stream)));
      });
      attempt(() => deps.audienceChanged(keep ?? new Set()));
    });
  });
}

export function createTeamSharingChange<Stream extends MemberStream>({ team, ...deps }: DepartmentMoveDeps<Stream> & { team: CloudTeam | null }) {
  if (team) watchDepartmentMoves(deps);
  return createSharingChange<Stream>({ ...deps, store: () => deps.store });
}
