import { meetingAddress } from "./meeting-address.ts";
import { roomLeadId } from "./room-steer-addressee.ts";
import type { GroupDefaultResponder } from "./store.ts";

type Member = { id: string; name: string; home?: unknown };
type Line = { id?: string; role?: string; kind?: string; text?: string; from?: { botId?: string; name?: string }; sender?: { name?: string } };

/** Who is in a meeting: the members who can answer now and live on this server. One that lives in another of the
 * person's places answers there, outside the meeting's rules, so it sits this one out. */
export function meetingRoster<M extends Member>(routable: readonly M[]): M[] {
  return routable.filter((member) => !member.home);
}

/** Who answers a line nobody is named in, when no model picks: the bot that spoke last in the meeting, else the room's
 * lead, else the first bot in it. Never everyone, whatever the room's setting: one unclear line must not make ten bots
 * answer. */
export function meetingFallback<M extends Member>(roster: readonly M[], history: readonly Line[], responder: GroupDefaultResponder): M[] {
  const present = new Map(roster.map((member) => [member.id, member]));
  const lastSpeaker = history.findLast((line) => line.role === "bot" && line.kind === "text" && present.has(line.from?.botId ?? ""))?.from?.botId;
  const lead = roomLeadId(responder);
  const chosen = (lastSpeaker && present.get(lastSpeaker)) || (lead && present.get(lead)) || roster[0];
  return chosen ? [chosen] : [];
}

export type MeetingNote = { kind: "shared-name"; name: string } | { kind: "not-here"; bot: string };

export interface MeetingLinePlan<M> {
  responders: M[];
  idleIds?: string[];
  greeting?: boolean;
  teamIntro?: boolean;
  parts?: Map<string, string[]>;
  missing?: string[];
  /** Nobody was named and no round was asked: a model may pick instead of `responders`. */
  open: boolean;
  /** Said aloud and written in the thread, after the person's line. */
  notes: MeetingNote[];
}

/** Who answers a spoken meeting line. `members` are every member that is not archived, so naming one that is away is
 * heard as that and answered with a note; `roster` is who is in the meeting. */
export function planMeetingLine<M extends Member>(text: string, members: readonly M[], roster: readonly M[], history: readonly Line[], responder: GroupDefaultResponder): MeetingLinePlan<M> {
  const address = meetingAddress(text, members, roster.length);
  const inMeeting = new Set(roster.map((member) => member.id));
  if (address.kind === "ambiguous") return { responders: [], open: false, notes: [{ kind: "shared-name", name: address.name }] };
  if (address.kind === "greeting") return { responders: meetingFallback(roster, history, responder), greeting: true, open: false, notes: [] };
  if (address.kind === "nobody") return { responders: [], open: false, notes: [] };
  if (address.kind === "round") return { responders: [...roster], open: false, notes: [], ...(address.teamIntro ? { teamIntro: true } : {}) };
  if (address.kind === "named") {
    const named = address.botIds.map((id) => members.find((member) => member.id === id)).filter((member): member is M => Boolean(member));
    return {
      ...(address.parts ? { parts: address.parts } : {}),
      ...(address.missing ? { missing: address.missing } : {}),
      ...(address.idleIds ? { idleIds: address.idleIds } : {}),
      responders: named.filter((member) => inMeeting.has(member.id)),
      open: false,
      notes: named.filter((member) => !inMeeting.has(member.id)).map((member) => ({ kind: "not-here", bot: member.name })),
    };
  }
  return { responders: meetingFallback(roster, history, responder), open: roster.length > 1 && !/^(?:hi|hello|hey|thanks|thank you|why|go ahead|and then)[.!?, ]*$/i.test(text.trim()), notes: [] };
}

/** What a member reads after the transcript on a meeting turn. `tools`: its engine has the agents tools, so it can save
 * work with meeting_work. */
export function meetingTurnNote(person: string, tools: boolean, roster: string[] = [], idle = false, parts?: string[], consult = false): string {
  if (consult) {
    return `\n\n(This is a live voice meeting. Teammates on the call: ${JSON.stringify(roster)}. The meeting's host has already answered ${person}'s line and recorded every piece of work in it. You are only asked this, as heard from ${person}: ${JSON.stringify(parts ?? [])}. Answer it from what you know, in one or two short spoken sentences, in the language ${person} speaks. No greeting, no lists, no offers of help, and never narrate tools, searches or internal steps. If you do not know, say so in a few words. Do not take, save or start any work on this turn.)`;
  }
  const voice = `This is a live voice meeting. Teammates on the call: ${JSON.stringify(roster)}. Speak one direct sentence, ideally under ten words. Skip greetings, introductions, repetition, lists and offers of help. Never narrate tools, searches or internal steps. Answer only your part of ${person}'s latest line, even if others answered first.`;
  if (idle) return `\n\n(${voice} You were asked to do nothing. Say only "No action for me." in the speaker's language. Do not save or cancel work.)`;
  const work = tools
    ? `Save work assigned to you with meeting_work (action take, short title, full details) before confirming. Never say you will do something without saving it. Confirm only the outcome, e.g. "Saved the research task." If saving fails, say so. Work starts after the meeting. If ${person} withdraws it, use action drop with the same title.`
    : `You cannot save work here. For assignments say ${person} can hand it to you after the meeting.`;
  const scope = parts?.length ? ` The host assigned you only these parts (quoted speech): ${JSON.stringify(parts)}. Use the full transcript for context and resolve dictation errors. Answer questions directly. Save only work the person actually asked you to do. Leave other parts alone.` : "";
  return `\n\n(${voice}${scope} For status, give only your blocker or result. If clear, say "Nothing pending." ${work} Never take a teammate's assignment. If asked to do nothing, just acknowledge.)`;
}

/** The meeting's lines, oldest first: people's lines and bots' answers only. */
export function meetingLines(history: readonly Line[], person: string): Array<{ id: string; speaker: string; text: string }> {
  return history
    .filter((line) => line.kind === "text" && line.text?.trim() && (line.role === "user" || line.role === "bot"))
    .map((line) => ({ id: line.id ?? "", speaker: line.role === "user" ? line.sender?.name ?? person : line.from?.name ?? "A teammate", text: line.text!.trim() }));
}

/** The meeting's recent lines for the router, oldest first. */
export function meetingRouteHistory(history: readonly Line[], person: string): Array<{ speaker: string; text: string }> {
  return meetingLines(history, person).map(({ speaker, text }) => ({ speaker, text }));
}
