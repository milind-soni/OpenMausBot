import type { Decider } from "./index.ts";
import type { MeetingRouteInput } from "../meeting-router.ts";
import { memberOption } from "./room-routing.ts";

export const MEETING_INSTRUCTIONS = "Who in this live voice meeting should answer `new_line`? A short follow-up such as \"okay, go ahead\", \"why?\" or \"and then?\" is for whoever spoke last. A line about a subject is for the teammate whose role covers it, even when someone else spoke last. Choose __nobody__ only when the line has no subject and is not a follow-up.";
export const FIRST_PART = "Which teammate's role covers the FIRST part of new_line, before 'and'? Choose __nobody__ if unclear.";
export const LAST_PART = "Which teammate's role covers the SECOND part of new_line, after 'and'? Choose __nobody__ if it is only a continuation or unclear.";
export const SEVERAL_INSTRUCTIONS = "Does `new_line` clearly ask more than one teammate to answer or act?";

/** Who should answer the line: nobody when Jev can't tell, null when it gave no answer. */
export async function meetingPick(decider: Pick<Decider, "ask">, input: MeetingRouteInput, signal: AbortSignal): Promise<string[] | null> {
  const person = "Host";
  const clean = (text: string) => (input.person ? text.replaceAll(input.person, person) : text).trim().slice(0, 200);
  const recent = input.history.slice(-8).map(({ speaker, text }) => ({
    from: input.members.some(m => m.name === speaker) ? speaker.slice(0, 80) : person, text: clean(text),
  }));
  const state = {
    room: clean(input.room).slice(0, 80), person, teammates: input.members.map(m => m.name.slice(0, 80)),
    ...(recent.length ? { recent_lines: recent } : {}), new_line: { from: person, text: clean(input.line) },
  };
  const options = Object.fromEntries(input.members.map(m => [m.id, memberOption(m)]));
  options.__nobody__ = "Nobody in particular: the line has no subject and is not a follow-up to what was just said.";
  const questions = {
    answer: { type: "choice", instructions: MEETING_INSTRUCTIONS, options },
    several: { type: "yesno", instructions: SEVERAL_INSTRUCTIONS },
  } as const;
  const pair = state.new_line.text.split(/ and /i).length === 2;
  const result = await decider.ask("meetingRouting", state, pair ? {
    ...questions,
    first: { ...questions.answer, instructions: FIRST_PART },
    last: { ...questions.answer, instructions: LAST_PART },
  } : questions, { signal, timeoutMs: 1500 });
  if (!result.ok || signal.aborted) return null;
  const { answer, several } = result.answers;
  if ("first" in result.answers && "last" in result.answers) {
    const { first, last } = result.answers;
    if (first.pTop >= 0.8 && last.pTop >= 0.8 && first.choice !== last.choice &&
        [first.choice, last.choice].every(id => input.members.some(m => m.id === id))) return [first.choice, last.choice];
  }
  if (!input.members.some(m => m.id === answer.choice)) return [];
  if (several.p < 0.5) return answer.pTop >= 0.5 ? [answer.choice] : [];
  const asked = input.members.map(m => m.id).filter(id => (answer.probabilities[id] ?? 0) >= 0.2)
    .sort((a, b) => answer.probabilities[b]! - answer.probabilities[a]!);
  // In a big room no one may reach the cutoff; the likeliest one still answers.
  return asked.length ? asked : [answer.choice];
}
