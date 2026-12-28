import type { RequestAuth } from "../request-auth.ts";
import type { TurnOwner } from "../turn-resources.ts";
import type { RoomPreviews } from "../browser/room-previews.ts";
import { PASS, type RouteHandler } from "./pass.ts";

type Selection = { botId: string; threadId: string; groupId: string };
type Match = { owner: TurnOwner; session: string; audience: `room:${string}` };

export function roomPreviewRoutes(deps: {
  previews: RoomPreviews;
  speakers(): Iterable<[string, { botId: string }]>;
  match(auth: RequestAuth, selection: Selection): Match | undefined;
}): RouteHandler {
  return async ({ method, path, auth, res, json }) => {
    const route = /^\/api\/groups\/([\w-]+)\/browser-previews(?:\/([\w-]+)\/([\w-]+))?$/.exec(path);
    if (!route || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    const [, groupId, threadId, botId] = route;
    const find = (thread: string, bot: string) => {
      const selection = { groupId: groupId!, threadId: thread, botId: bot };
      const initial = deps.match(auth, selection);
      if (!initial) return;
      const { session, audience, owner } = initial;
      const current = () => {
        const next = deps.match(auth, selection);
        return next?.owner === owner && next.session === session && next.audience === audience ? owner : undefined;
      };
      return { current, target: { botId: bot, session, audience } };
    };
    if (threadId && botId) {
      const source = find(threadId, botId);
      const frame = source && await deps.previews.frame(source.current, source.target);
      return frame && source.current() ? json(res, 200, frame) : json(res, 404, {});
    }
    const browsers = [];
    for (const [thread, speaker] of deps.speakers()) {
      const source = find(thread, speaker.botId);
      if (source && deps.previews.available(source.current, source.target)) browsers.push({ threadId: thread, botId: speaker.botId });
    }
    return json(res, 200, { browsers });
  };
}
