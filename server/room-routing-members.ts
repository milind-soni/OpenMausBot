import type { GroupDefaultResponder } from "./store.ts";

export function roomTurnMembers<Member extends { id: string; hidden?: boolean; home?: { gone?: unknown } }>(
  members: readonly Member[],
  heldInRoom: (member: Member) => boolean,
  botHeld: (member: Member) => boolean,
) {
  const availableMembers = members.filter((member) => !member.hidden);
  const present = availableMembers.filter((member) => !heldInRoom(member));
  // A member that lives in another of the person's places (`home`) answers in the room; it does not lead a team run here.
  const goalMembers = present.filter((member) => !member.home);
  // One that cannot be reached now (its link is off, or its place no longer has it) stays a member and is picked by nobody but the person naming it.
  const routableMembers = present.filter((member) => !botHeld(member) && !member.home?.gone);
  return { availableMembers, goalMembers, routableMembers };
}

export function autoRoomDefault(
  responder: GroupDefaultResponder,
  routableMembers: readonly { id: string }[],
  replyBot?: { id: string },
): GroupDefaultResponder {
  if (responder.kind !== "auto") return responder;
  const lead = replyBot ?? routableMembers.find((member) => member.id === responder.fallbackBotId) ?? routableMembers[0];
  return lead ? { kind: "member", botId: lead.id } : responder;
}

/** In a room thread on Auto, the bot the person last named on its own keeps the thread: a follow-up that names no one
 * goes back to it, not to whichever bot spoke last (a teammate it handed work to, say). Naming another bot moves it. */
export function lastAddressedBot<Member extends { id: string }>(
  history: readonly { role?: string; kind?: string; text?: string; widgetPress?: unknown }[],
  routableMembers: readonly Member[],
  named: (text: string) => readonly { id: string }[],
): Member | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    // A widget answer's text is a form value, not someone the person named.
    if (message.role !== "user" || message.kind !== "text" || !message.text || message.widgetPress) continue;
    const bots = named(message.text);
    if (bots.length === 1) return routableMembers.find((member) => member.id === bots[0]!.id);
    if (bots.length > 1) return undefined;
  }
  return undefined;
}

export function roomWidgetAuthor<Member extends { id: string }>(members: readonly Member[], widgetBotId?: string, authorId?: string): Member | undefined {
  if (!widgetBotId) return undefined;
  const author = members.find(member => member.id === widgetBotId);
  if (!author || author.id !== authorId) throw Object.assign(new Error("the card author is unavailable"), { status: 409 });
  return author;
}
