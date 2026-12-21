import { speechCaller } from "./speech-caller.ts";
import { createHash } from "node:crypto";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord } from "../store.ts";
import type { ChannelRouteDeps } from "./channels.ts";

export function roomSpeechAudience(deps: ChannelRouteDeps, auth: RequestAuth, group: GroupRecord) {
  const { id, name, threadId, memberIds } = group;
  const caller = speechCaller(auth);
  // A sign-out while the body was read revokes the session: its speech never reaches the room.
  if (!caller || (auth.kind === "session" && deps.sessionLive && !deps.sessionLive(auth.session.id)) || (auth.kind === "loopback" && !deps.pairedDesktop) || group.dm || !name.trim() || !memberIds.length ||
      !deps.threadShown?.(auth, threadId) || !deps.store.groupTaskByThread(id, threadId)) return null;

  const far = new Map(deps.publicGroupState(group).farMembers?.map(member => [member.id, member]));
  const members = [];
  for (const botId of memberIds) {
    const bot = deps.store.bot(botId);
    if (!bot?.name.trim()) return null;
    if (botId.startsWith("link-")) {
      const linked = far.get(botId);
      if (linked?.state !== "ok" || !linked.place.trim() || !linked.name.trim()) return null;
      members.push({ id: botId, name: linked.name, place: linked.place });
    } else {
      members.push({ id: botId, name: bot.name });
    }
  }

  const readers = deps.threadOwnerChoices?.(threadId);
  if (deps.threadOwnerChoices && (!readers?.length || readers.some(person => !person.key || !person.email.trim()))) return null;
  const people = readers?.map(({ name, email }) => ({ name, email })) ?? [];
  const destination = { id, threadId, name, members, people, mentionsOnly: group.defaultResponder.kind === "mentions" };
  const audience = createHash("sha256")
    .update(JSON.stringify([caller.binding, destination, readers?.map(person => person.key)]))
    .digest("hex");
  return { ...destination, audience, ...(caller.paired ? { paired: true } : {}) };
}
