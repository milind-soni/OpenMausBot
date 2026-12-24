import { randomUUID } from "node:crypto";
import type { MeetingBlockerAction, MeetingBlockersView } from "../shared/wire.ts";
import { meetingChoices } from "../shared/meeting-choice.ts";
import { meetingAddress } from "./meeting-address.ts";
import type { MeetingBrainDeps } from "./meeting-brain.ts";
import type { BlockerResolution } from "./meeting-director.ts";
import { checkWorkNotes, type BlockerCheck, type ReviewedNotes, type WorkNote } from "./meeting-blocker-notes.ts";
import { blockerQuestions, sameWorkReply, stillOpen, type BlockerQuestion, type BlockerSources } from "./meeting-blocker-sources.ts";
import { addressedChoice, askedForBlockers, spokenBlockerAction, unclearDecision, wantsTime } from "./meeting-blocker-voice.ts";
import { MEETING_LIMITS, type BlockerRound, type MeetingRecord, type MeetingRefusal } from "./room-meetings.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";

interface BlockerDeps {
  sources(meeting: MeetingRecord): BlockerSources;
  seats(meeting: MeetingRecord): Array<{ id: string; name: string }>;
  save(meeting: MeetingRecord, round: BlockerRound): void;
  say(meeting: MeetingRecord, botId: string, text: string, view?: MeetingBlockersView): void;
  click(meeting: MeetingRecord, text: string): void;
  /** Questions heard in the room's earlier meetings and never answered. */
  earlier?(meeting: MeetingRecord): BlockerRound["entries"];
}

type Entry = BlockerRound["entries"][number];
interface OpenOptions {
  /** Open only when there is something to ask or recall. */
  onlyIfPrepared?: boolean;
  reviewed?: ReviewedNotes;
  /** False once the work replies were checked. */
  inspect?: boolean;
  /** How each teammate, by id, recalls what was left open; a plain line stands in for one that is missing. */
  reminders?: Record<string, string>;
}

type Reply = MeetingBlockerAction | { repeat: true } | { answer: string } | { correct: number; pick: number }
  | (BlockerResolution & { words: string });
/** Notes on the director's line stay short however many questions have piled up. */
const LEFT_NOTES = 8;
const stale = (): MeetingRefusal => ({ status: 409, code: "blocker_changed", error: "This question has changed." });
const next = (round: BlockerRound) => round.entries.findIndex((e, index) => e.answer === undefined && index !== round.active);
const heardUnanswered = (entry: Entry) => Boolean(entry.presented && !entry.unavailable && !entry.answer);
export const activeBlocker = (meeting: MeetingRecord) => {
  const round = meeting.blockers;
  return round && round.active !== null ? round.entries[round.active] : undefined;
};

function previousDecision(round: BlockerRound) {
  if (round.last === undefined || round.last === round.active) return;
  const entry = round.entries[round.last];
  return entry?.presented && !entry.unavailable && entry.answer ? entry : undefined;
}

export function blockerView(round: BlockerRound): MeetingBlockersView {
  const current = round.active === null ? null : round.entries[round.active];
  const results = round.entries.flatMap((entry, index) => entry.presented && !entry.unavailable && !entry.carried && entry.answer !== undefined
    ? [{ number: index + 1, botId: entry.botId, question: entry.question, answer: entry.answer, withdrawn: entry.withdrawn }] : []);
  if (current && round.last !== undefined) {
    const last = round.last + 1;
    results.sort((a, b) => Number(a.number === last) - Number(b.number === last));
  }
  const counted = (entry: Entry) => !entry.carried && Boolean(current || !entry.unavailable);
  return {
    token: round.token, total: round.entries.filter(counted).length,
    current: current && round.active !== null ? {
      number: round.active + 1, place: round.entries.slice(0, round.active + 1).filter(counted).length, botId: current.botId, question: current.question, choices: current.choices,
      allowsCustom: !current.source.fixedOptions,
      nextBotId: round.entries[next(round)]?.botId,
    } : null,
    results,
  };
}

function spoken(question: BlockerQuestion): string {
  const labels = meetingChoices(question.choices).map(({ key, text }) => key + ". " + text);
  return [question.question, labels.join(". ")].filter(Boolean).join(" ");
}

/** Which question a reply is about: the last one decided, one named by its number, or the one being asked. */
function answeredIndex(round: BlockerRound, action: Reply): number | null | undefined {
  if ("resolve" in action) {
    if (action.resolve === "previous") return round.last;
    if (typeof action.resolve === "number") return action.resolve - 1;
    return round.active;
  }
  return "correct" in action ? action.correct : round.active;
}

/** What a reply records as the decision; null when it decides nothing. */
function answerText(entry: Entry, action: Reply): string | null | undefined {
  if ("resolve" in action) {
    const words = action.words.trim();
    return action.as === "add" ? entry.answer + "\n" + words : words;
  }
  if ("pick" in action) return entry.choices[action.pick - 1];
  if ("answer" in action && !entry.source.fixedOptions) return action.answer.trim();
  return null;
}

export function createMeetingBlockers(deps: BlockerDeps) {
  /** Whether a question is still waiting and its owner is here to take the answer. */
  function answerable(meeting: MeetingRecord): (entry: BlockerQuestion) => boolean {
    const sources = deps.sources(meeting);
    const seats = deps.seats(meeting);
    return (entry) => seats.some(s => s.id === entry.botId) && stillOpen(sources, entry);
  }

  function unclear(meeting: MeetingRecord) {
    const current = activeBlocker(meeting);
    if (current) deps.say(meeting, current.botId, serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.choiceUnclear"));
  }

  function show(meeting: MeetingRecord, round: BlockerRound, previous?: { botId: string; text: string; keepFloor?: boolean }, follow?: "check" | (() => void)) {
    const seats = deps.seats(meeting);
    const original = round.active;
    const available = answerable(meeting);
    while (round.active !== null && !available(round.entries[round.active]!)) {
      const current = round.entries[round.active]!;
      current.unavailable = true;
      if (!current.answer) current.answer = null;
      const at = next(round);
      round.active = at < 0 ? null : at;
    }
    if (round.active !== null) {
      const asked = round.entries[round.active]!;
      asked.presented = true;
      delete asked.carried;
    }
    round.token = randomUUID();
    deps.save(meeting, round);
    const view = blockerView(round);
    if (follow && !view.current) view.continuing = true;
    if (previous?.keepFloor && original === round.active) {
      deps.say(meeting, previous.botId, previous.text, view);
      return;
    }
    if (previous) deps.say(meeting, previous.botId, previous.text, view.current ? undefined : view);
    if (typeof follow === "function") follow();
    if (view.current) {
      deps.say(meeting, view.current.botId, spoken(round.entries[view.current.number - 1]!), view);
    } else if (!previous && seats[0]) {
      deps.say(meeting, seats[0].id, serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.noQuestions"), view);
    }
  }

  function unanswered(meeting: MeetingRecord): (entry: Entry) => boolean {
    const available = answerable(meeting);
    return (entry) => heardUnanswered(entry) && available(entry);
  }

  /** A new meeting starts knowing what was heard and left open in the room's earlier ones. */
  function recall(meeting: MeetingRecord) {
    if (meeting.blockers || !deps.earlier) return;
    const sources = deps.sources(meeting);
    const entries = deps.earlier(meeting).filter(entry => stillOpen(sources, entry))
      .map(({ botId, question, choices, source }): Entry => ({ botId, question, choices, source, presented: true, answer: null, carried: true }));
    if (entries.length) deps.save(meeting, { token: randomUUID(), active: null, entries });
  }

  /** Brings up what a teammate's person heard before, in one short line: reading it all again would ignore their answer. */
  function remind(meeting: MeetingRecord, entries: readonly Entry[], reminders: OpenOptions["reminders"], more = false): string[] {
    const owners = [...new Set(entries.map(entry => entry.botId))];
    for (const entry of entries) delete entry.carried;
    const round = meeting.blockers!;
    deps.save(meeting, round);
    for (const id of owners) {
      deps.say(meeting, id, reminders?.[id] ?? serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.stillLeftOpen"),
        more ? undefined : { ...blockerView(round), continuing: true });
    }
    return owners;
  }

  /** Asks the teammates for what they need from the person: a question not heard yet comes first, then a new one. One
   * already heard is only brought to mind, until the person asks for it. */
  function open(meeting: MeetingRecord, forIds?: string[], options: OpenOptions = {}): boolean | BlockerCheck {
    const { onlyIfPrepared, reviewed, inspect = true, reminders } = options;
    const seats = deps.seats(meeting).filter(member => !forIds || forIds.includes(member.id));
    if (!seats.length) return false;
    recall(meeting);
    const old = meeting.blockers;
    const sources = deps.sources(meeting);
    const available = answerable(meeting);
    const askedOf = (entry: BlockerQuestion) => seats.some(s => s.id === entry.botId);
    const active = activeBlocker(meeting);
    if (old && active && heardUnanswered(active) && available(active)) {
      const others = seats.map(s => s.id).filter(id => id !== active.botId);
      if (!forIds || !others.length) {
        remind(meeting, [active], reminders);
        return true;
      }
      act(meeting, old.token, { later: true }, false, "check");
      return open(meeting, others, options);
    }
    const individual = forIds && forIds.length > 1 && old?.active == null;
    if (old && !individual) {
      const notHeard = (entry: Entry) => !entry.presented && !entry.unavailable && askedOf(entry);
      if (active && forIds && !available(active)) {
        // The question being asked no longer stands: the teammate asked about answers next, not whoever is next in line.
        active.unavailable = true;
        active.answer ??= null;
        const index = old.entries.findIndex(entry => entry.answer === undefined && askedOf(entry) && available(entry));
        if (index >= 0) {
          show(meeting, { ...old, active: index });
          return true;
        }
      } else if (active) {
        if (old.entries.some(entry => (entry === active || entry.answer === undefined) && available(entry))) {
          show(meeting, { ...old });
          return true;
        }
      } else {
        const index = old.entries.findIndex(entry => notHeard(entry) && available(entry));
        if (index >= 0) {
          for (const entry of old.entries) if (notHeard(entry)) delete entry.answer;
          show(meeting, { ...old, active: index });
          return true;
        }
      }
    }
    const previous = old?.entries.filter(entry => entry.answer || (!entry.unavailable && available(entry))) ?? [];
    const pending: WorkNote[] = [];
    const working = new Set<string>();
    const candidates = blockerQuestions(sources, seats.map(s => s.id), {
      working: id => working.add(id),
      read: note => {
        const checked = reviewed?.get(note.source.textHash);
        if (checked === undefined && !previous.some(e => e.source.textHash === note.source.textHash)) pending.push(note);
        return checked;
      },
    })
      .filter(q => !previous.some(e => e.source.messageId === q.source.messageId && e.source.threadId === q.source.threadId && e.source.textHash === q.source.textHash))
      .slice(0, Math.max(0, MEETING_LIMITS.perMeeting - previous.filter(entry => !entry.carried).length));
    if (inspect && reviewed && pending.length) {
      const token = old?.token;
      const current = () => meeting.state === "open" && meeting.blockers?.token === token;
      return checkWorkNotes(pending, reviewed, note => current() && deps.seats(meeting).some(s => s.id === note.botId) &&
          sameWorkReply(deps.sources(meeting), note), () => {
        if (current()) open(meeting, forIds, { reviewed, inspect: false, reminders });
      });
    }
    const feedbackFor = (group: typeof seats, alternate = false) => {
      const elsewhere = (threadId: string, messageId?: string) => sources.reads(threadId)
        && !previous.some(({ source }) => source.threadId === threadId && (!messageId || source.messageId === messageId));
      const cards = sources.cards();
      const waiting = group.find(seat => cards.some(card => !card.copyOf && card.botId === seat.id && elsewhere(card.threadId, card.messageId))
        || sources.waiting?.(seat.id).some(id => elsewhere(id)));
      const language = conversationLanguage(meeting.threadId);
      if (waiting) return { botId: waiting.id, text: serverLine(language, "server.roomMeetings.reviewInChat"), clear: false };
      const unchecked = group.find(seat => pending.some(note => note.botId === seat.id));
      if (unchecked) return { botId: unchecked.id, text: serverLine(language, "server.roomMeetings.checkIncomplete"), clear: false };
      const busy = group.find(seat => working.has(seat.id));
      if (busy) return { botId: busy.id, text: serverLine(language, "server.roomMeetings.workPending"), clear: false };
      return { botId: group[0]!.id, text: serverLine(language, alternate ? "server.roomMeetings.nothingPending" : "server.roomMeetings.noQuestions"), clear: true };
    };
    const left = previous.filter(entry => heardUnanswered(entry) && askedOf(entry));
    // Carried questions go last: they are not part of this meeting's count until they come up.
    const entries: Entry[] = [...previous.filter(e => !e.carried), ...candidates, ...previous.filter(e => e.carried)];
    if (individual) {
      for (const entry of entries) {
        if (!entry.presented && askedOf(entry)) delete entry.answer;
        else entry.answer ??= null;
      }
      const at = entries.findIndex(entry => entry.answer === undefined);
      seats.forEach((seat, index) => {
        if (entries.some(e => e.botId === seat.id && e.answer === undefined)) return;
        const own = left.filter(entry => entry.botId === seat.id);
        if (own.length) { remind(meeting, own, reminders, at >= 0); return; }
        const feedback = feedbackFor([seat], index % 2 === 0);
        deps.say(meeting, feedback.botId, feedback.text);
      });
      if (at >= 0) {
        const last = old?.last === undefined ? undefined : entries.findIndex(e => e === old.entries[old.last!]);
        show(meeting, { token: "", active: at, entries, last: last !== undefined && last >= 0 ? last : undefined });
      }
      return true;
    }
    if (!candidates.length) {
      if (onlyIfPrepared && old?.active == null && !left.length) return false;
      const feedback = feedbackFor(seats);
      if (left.length) {
        if (old?.active != null) deps.save(meeting, { token: randomUUID(), active: null, entries });
        remind(meeting, left, reminders);
        if (!feedback.clear) deps.say(meeting, feedback.botId, feedback.text);
        return true;
      }
      if (old?.active != null) show(meeting, { token: "", active: null, entries: previous }, feedback);
      else deps.say(meeting, feedback.botId, feedback.text);
      return true;
    }
    show(meeting, { token: "", active: entries.indexOf(candidates[0]!), entries });
    return true;
  }

  function act(meeting: MeetingRecord, token: string, action: Reply, click = false, follow?: "check" | (() => void)): MeetingRefusal | null {
    const round = meeting.blockers;
    if (!round || round.token !== token || meeting.state !== "open") return stale();
    const language = conversationLanguage(meeting.threadId);
    if ("review" in action) {
      const index = action.review - 1;
      const asked = round.entries[index];
      if (!asked?.presented || asked.unavailable || asked.answer === undefined || !stillOpen(deps.sources(meeting), asked)) return stale();
      show(meeting, { ...round, active: index });
      return null;
    }
    const resolution = "resolve" in action ? action : null;
    const prior = resolution?.resolve === "previous";
    if (prior && !previousDecision(round)) return stale();
    const index = answeredIndex(round, action);
    if (index == null) return stale();
    const current = round.entries[index];
    if (!current?.presented || current.unavailable) return stale();
    if (!answerable(meeting)(current)) {
      const by = deps.seats(meeting).find(member => member.id === current.botId) ?? deps.seats(meeting)[0];
      show(meeting, round, by && { botId: by.id, text: serverLine(language, "server.roomMeetings.choiceChanged") });
      return stale();
    }
    if ("repeat" in action) {
      show(meeting, round);
      return null;
    }
    if (resolution && (click || current.source.fixedOptions || !resolution.words.trim() || (resolution.as === "add" && (!prior || current.withdrawn)))) {
      if (!click) unclear(meeting);
      return stale();
    }
    const answer = answerText(current, action);
    if ((resolution || "pick" in action || "answer" in action) && (!answer || answer.length > MEETING_LIMITS.details)) {
      if (!click) unclear(meeting);
      return stale();
    }
    if (answer && !current.answer) {
      const taken = [...meeting.items.filter(i => i.state !== "dropped"), ...round.entries.filter(e => e.answer)];
      if (taken.length >= MEETING_LIMITS.perMeeting || taken.filter(e => e.botId === current.botId).length >= MEETING_LIMITS.perBot) {
        const error = serverLine(language, "server.roomMeetings.choiceLimit");
        deps.say(meeting, current.botId, error);
        return { status: 409, code: "too_many", error };
      }
    }
    const acknowledgement = resolution?.text ?? (answer ? serverLine(language, "server.roomMeetings.choiceSaved", { choice: answer }) : serverLine(language, "server.roomMeetings.leftOpen"));
    if (click) deps.click(meeting, answer || serverLine(language, "server.roomMeetings.deferChoice"));
    if ("stop" in action) {
      for (const entry of round.entries) entry.answer ??= null;
    } else {
      current.answer = answer ?? null;
      if (resolution?.as === "withdraw") current.withdrawn = true;
      else delete current.withdrawn;
      delete current.carried;
      round.last = index;
    }
    if (follow === "check") for (const entry of round.entries) entry.answer ??= null;
    const aside = index !== round.active;
    const at = aside ? round.active ?? -1 : next(round);
    show(meeting, { ...round, active: at < 0 ? null : at }, { botId: current.botId, text: acknowledgement, keepFloor: aside }, follow);
    return null;
  }

  function hear(meeting: MeetingRecord, text: string, reviewed?: ReviewedNotes): boolean | BlockerCheck {
    const directed = Boolean(reviewed);
    const seats = deps.seats(meeting);
    recall(meeting);
    const round = meeting.blockers;
    const current = activeBlocker(meeting);
    if (round) {
      if (current && wantsTime(text)) return true;
      const line = text.trim().replace(/[.! ]+$/, "");
      const addressed = addressedChoice(line, seats);
      if (addressed?.id !== undefined) {
        const owner = addressed.id;
        const previous = round.entries.flatMap((entry, i) => entry.botId === owner && entry.presented && !entry.unavailable && !entry.carried && entry.answer !== undefined ? [i] : []);
        const same = current?.botId === owner;
        const index = same ? round.active! : previous.length === 1 ? previous[0]! : null;
        const action = spokenBlockerAction(addressed.value, index === null ? current?.choices ?? [] : round.entries[index]!.choices);
        if (action && (same || current || (index !== null && "pick" in action))) {
          if (same) act(meeting, round.token, action);
          else if (index !== null && "pick" in action) act(meeting, round.token, { correct: index, pick: action.pick });
          else unclear(meeting);
          return true;
        }
      }
      if (current && addressed?.ambiguous && /\b(?:take|choose|pick|option|make that|go with|[a-l]|\d{1,2})\b/i.test(line)) {
        const picks = addressed.parts.filter(part => {
          const intent = spokenBlockerAction(part, current.choices);
          return intent && "pick" in intent;
        });
        if (directed && picks.length < 2) return false;
        unclear(meeting);
        return true;
      }
      const change = /^(?:(?:actually|sorry|no)[ ,]+)?(?:i mean|i meant|make that|change (.+?) to) (.+)$/i.exec(line);
      const back = /^(?:go back(?: to)?|change|revisit|back to)(?: (.+?))?$/i.exec(line);
      if (change || back) {
        const who = (change ?? back)![1]?.toLocaleLowerCase();
        const matches = round.entries.flatMap((entry, i) => {
          const name = seats.find(s => s.id === entry.botId)?.name.toLocaleLowerCase();
          if (!entry.presented || entry.answer === undefined || entry.unavailable) return [];
          return (who ? name === who || who === String(i + 1) : i === round.last) ? [i] : [];
        });
        if (matches.length === 1) {
          const index = matches[0]!;
          const pick = change && spokenBlockerAction(change[2]!, round.entries[index]!.choices);
          if (directed && change && (!pick || !("pick" in pick))) return false;
          if (change && !pick && /\bfor\b/i.test(change[2]!)) { unclear(meeting); return true; }
          act(meeting, round.token, pick && "pick" in pick ? { correct: index, pick: pick.pick } : { review: index + 1 });
          return true;
        }
        if (current && change && !who) {
          const pick = spokenBlockerAction(change[2]!, current.choices);
          if (pick && "pick" in pick) act(meeting, round.token, pick);
          else if (directed) return false;
          else unclear(meeting);
          return true;
        }
      }
      if (current) {
        const action = spokenBlockerAction(text, current.choices);
        if (action) { act(meeting, round.token, action); return true; }
        if (current.choices.length && /^(?:yes|yeah|no|nope|maybe|either|not sure|i don['’]?t know)$/i.test(line)) {
          unclear(meeting);
          return true;
        }
        const free = !current.choices.length && /^my answer is[,:]?\s+(.+)$/i.exec(line);
        if (free) {
          const answer = free[1]!;
          if (directed && seats.some(s => s.id !== current.botId && answer.toLocaleLowerCase().includes(s.name.toLocaleLowerCase()))) return false;
          if (wantsTime(answer) || (unclearDecision(answer) && !/^(?:yes|no)$/i.test(answer))) {
            if (directed) return false;
            unclear(meeting);
          } else act(meeting, round.token, { answer });
          return true;
        }
      }
    }
    if (!askedForBlockers(text, seats.map(s => s.name), true)) return false;
    const address = meetingAddress(text, seats);
    if (address.kind === "ambiguous") return false;
    // What to say about a question they already heard takes the whole conversation, not a pattern.
    if (directed && meeting.blockers?.entries.some(unanswered(meeting))) return false;
    return open(meeting, address.kind === "named" ? address.botIds : undefined, { onlyIfPrepared: /\bbrokers?\b/i.test(text), reviewed });
  }

  function forDirector(current: () => MeetingRecord): NonNullable<MeetingBrainDeps["blockers"]> {
    const reviewed: ReviewedNotes = new Map();
    const context = (round: BlockerRound, entry: BlockerQuestion) => ({
      token: round.token, botId: entry.botId, question: entry.question, choices: entry.choices, allowsCustom: !entry.source.fixedOptions,
    });
    return {
      current: () => {
        const meeting = current(), entry = activeBlocker(meeting);
        return entry && context(meeting.blockers!, entry);
      },
      previous: () => {
        const meeting = current(), round = meeting.blockers;
        const entry = round && previousDecision(round);
        if (!entry?.answer || !answerable(meeting)(entry)) return;
        return { ...context(round!, entry), answer: entry.answer, withdrawn: entry.withdrawn };
      },
      left: () => {
        const meeting = current();
        recall(meeting);
        const round = meeting.blockers, waiting = unanswered(meeting);
        return (round?.entries ?? []).flatMap((entry, i) => i !== round!.active && entry.answer === null && waiting(entry)
          ? [{ ...context(round!, entry), id: i + 1, ...(entry.carried ? { fromEarlierMeeting: true as const } : {}) }] : []).slice(-LEFT_NOTES);
      },
      hear: text => hear(current(), text, reviewed),
      open: (target, reminders) => open(current(), typeof target === "string" ? [target] : target, { reviewed, reminders }),
      reply: (token, action) => act(current(), token, action),
      handoff: (token, action, follow, reminders) => {
        const meeting = current();
        if (act(meeting, token, action, false, Array.isArray(follow) ? "check" : follow)) return false;
        return Array.isArray(follow) ? open(meeting, follow, { reviewed, reminders }) : true;
      },
      unclear: () => unclear(current()),
    };
  }

  return { open, act, hear, unclear, forDirector };
}
