// Reads the events in an iCalendar object (RFC 5545) the way a bot shows them: times as written with their time zone, an
// all-day event as its date, and a repeat rule as its RRULE text rather than every time it happens.

/** A time as the event gives it: a date for an all-day event, else a date and time, with Z when it is in UTC. */
export type ICalTime = { date: string } | { dateTime: string; timeZone?: string };

/** An extra time from RDATE: a period (VALUE=PERIOD) also carries its end or its ISO 8601 length. */
export type ICalAdded = ICalTime & { end?: ICalTime; duration?: string };

export interface ICalEvent {
  uid: string;
  title: string;
  start: ICalTime;
  end?: ICalTime;
  /** An ISO 8601 length (DURATION), when the event gives one instead of an end. */
  duration?: string;
  location?: string;
  description?: string;
  status?: string;
  /** How it repeats, as the event's RRULE. */
  repeats?: string;
  /** On a changed repeat, which one it replaces. */
  replaces?: ICalTime;
  /** Repeats the series skips (EXDATE). */
  skips?: ICalTime[];
  /** Times the series also happens, beyond its rule (RDATE); a period also has its end or duration. */
  adds?: ICalAdded[];
}

interface ContentLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** One line `NAME;PARAM=a;PARAM="b:c":value`, or null when it has no value. */
function contentLine(line: string): ContentLine | null {
  let quoted = false;
  const breaks: number[] = [];
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === ";") breaks.push(at);
    else if (!quoted && char === ":") {
      const head = [0, ...breaks].map((from, index) => line.slice(from === 0 ? 0 : from + 1, breaks[index] ?? at));
      const params: Record<string, string> = {};
      for (const param of head.slice(1)) {
        const equals = param.indexOf("=");
        if (equals > 0) params[param.slice(0, equals).toUpperCase()] = param.slice(equals + 1).replace(/^"|"$/gu, "");
      }
      return { name: head[0]!.toUpperCase(), params, value: line.slice(at + 1) };
    }
  }
  return null;
}

const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/gu, (_whole, char: string) => (char === "n" || char === "N" ? "\n" : char));

function timeOf(line: ContentLine): ICalTime | null {
  const date = /^(\d{4})(\d{2})(\d{2})$/u.exec(line.value);
  if (date) return { date: `${date[1]}-${date[2]}-${date[3]}` };
  const time = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/u.exec(line.value);
  if (!time) return null;
  const dateTime = `${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}${time[7]}`;
  return !time[7] && line.params.TZID ? { dateTime, timeZone: line.params.TZID } : { dateTime };
}

/** Every VEVENT in the text, its alarms and other parts left out. One with no UID or start isn't an event and is skipped. */
export function parseEvents(text: string): ICalEvent[] {
  const events: ICalEvent[] = [];
  const open: string[] = [];
  let fields = new Map<string, ContentLine>();
  let lists: { EXDATE: ICalTime[]; RDATE: ICalAdded[] } = { EXDATE: [], RDATE: [] };
  for (const raw of text.replace(/\r?\n[ \t]/gu, "").split(/\r?\n/u)) {
    const line = contentLine(raw);
    if (!line) continue;
    if (line.name === "BEGIN") {
      open.push(line.value.toUpperCase());
      if (line.value.toUpperCase() === "VEVENT") {
        fields = new Map();
        lists = { EXDATE: [], RDATE: [] };
      }
    } else if (line.name === "END") {
      if (open.pop() === "VEVENT") {
        const event = eventOf(fields, lists);
        if (event) events.push(event);
      }
    } else if (open.at(-1) === "VEVENT" && (line.name === "EXDATE" || line.name === "RDATE")) {
      for (const value of line.value.split(",")) {
        const [from = "", until] = value.split("/");
        const time = timeOf({ ...line, value: from });
        if (!time) continue;
        if (line.name === "EXDATE" || until === undefined) lists[line.name].push(time);
        else if (/^[+-]?P/u.test(until)) lists.RDATE.push({ ...time, duration: until });
        else {
          const end = timeOf({ ...line, value: until });
          if (end) lists.RDATE.push({ ...time, end });
        }
      }
    } else if (open.at(-1) === "VEVENT" && !fields.has(line.name)) fields.set(line.name, line);
  }
  return events;
}

function eventOf(fields: Map<string, ContentLine>, lists: { EXDATE: ICalTime[]; RDATE: ICalAdded[] }): ICalEvent | null {
  const uid = fields.get("UID")?.value;
  const startLine = fields.get("DTSTART");
  const start = startLine && timeOf(startLine);
  if (!uid || !start) return null;
  const text = (name: string) => {
    const value = fields.get(name)?.value;
    return value ? unescapeText(value) : undefined;
  };
  const endLine = fields.get("DTEND");
  const replacesLine = fields.get("RECURRENCE-ID");
  const event: ICalEvent = { uid, title: text("SUMMARY") ?? "", start };
  const optional: Partial<ICalEvent> = {
    end: (endLine && timeOf(endLine)) || undefined,
    duration: fields.get("DURATION")?.value,
    location: text("LOCATION"),
    description: text("DESCRIPTION"),
    status: fields.get("STATUS")?.value,
    repeats: fields.get("RRULE")?.value,
    replaces: (replacesLine && timeOf(replacesLine)) || undefined,
    skips: lists.EXDATE.length ? lists.EXDATE : undefined,
    adds: lists.RDATE.length ? lists.RDATE : undefined,
  };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) Object.assign(event, { [key]: value });
  return event;
}
