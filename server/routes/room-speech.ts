import type { RouteContext } from "./pass.ts";
import { speechCaller } from "./speech-caller.ts";
import { createHash } from "node:crypto";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord } from "../store.ts";
import type { ChannelRouteDeps } from "./channels.ts";

function roomSpeechAudience(deps: ChannelRouteDeps, auth: RequestAuth, group: GroupRecord, threadId: string, meetingId: string) {
  const { id, name, memberIds } = group;
  const caller = speechCaller(auth);
  // A sign-out while the body was read revokes the session: its speech never reaches the room.
  if (!caller || (auth.kind === "session" && deps.sessionLive && !deps.sessionLive(auth.session.id)) || (auth.kind === "loopback" && !deps.pairedDesktop) || group.dm || !name.trim() || !memberIds.length ||
      !deps.threadShown?.(auth, threadId) || !deps.store.groupTaskByThread(id, threadId) ||
      !deps.meetingLine || deps.meetingLine(auth, id, threadId, meetingId)) return null;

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
  const destination = { id, threadId, meetingId, name, members, people };
  const audience = createHash("sha256")
    .update(JSON.stringify([caller.binding, destination, readers?.map(person => person.key)]))
    .digest("hex");
  return { ...destination, audience, ...(caller.paired ? { paired: true } : {}) };
}

export function speechTarget(body: Record<string, unknown>) {
  const { threadId, meetingId } = body;
  if (typeof threadId !== "string" || !/^[\w-]+$/.test(threadId) ||
      typeof meetingId !== "string" || !/^meeting-[\w-]{1,80}$/.test(meetingId)) return null;
  if (Object.keys(body).length === 2) return { threadId, meetingId, lookup: true };
  if (Object.keys(body).some(key => !["threadId", "meetingId", "text", "audience", "grant"].includes(key)) || typeof body.text !== "string" || typeof body.audience !== "string") return null;
  return { threadId, meetingId, lookup: false };
}

export function sendRoomAudience(deps: ChannelRouteDeps, id: string, { auth, res, json }: Pick<RouteContext, "auth" | "res" | "json">, target: { threadId: string; meetingId: string }) {
  const group = deps.store.group(id);
  const audience = group && roomSpeechAudience(deps, auth, group, target.threadId, target.meetingId);
  if (!audience) return json(res, 409, { error: "meeting audience unavailable", code: "speech_changed" });
  res.setHeader("Cache-Control", "no-store");
  return json(res, 200, audience);
}

export function checkRoomSpeech(deps: ChannelRouteDeps, { auth, req, res }: Pick<RouteContext, "auth" | "req" | "res">, group: GroupRecord, target: { threadId: string; meetingId: string }, body: Record<string, unknown>) {
  const live = !req.aborted && !res.destroyed && roomSpeechAudience(deps, auth, group, target.threadId, target.meetingId);
  if (!live || live.audience !== body.audience) {
    return { code: "speech_changed", error: "room audience changed" };
  }
  const approved = deps.ownCloudSpeech?.admit(auth, req) ??
    deps.admitSpeech?.(body.grant, live.audience, undefined, auth.kind === "session" ? auth.session.id : undefined);
  if (!approved?.()) {
    return { code: "speech_approval_required", error: "call approval required" };
  }
}
