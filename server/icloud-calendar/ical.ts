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

/** The text's content lines, each folded line joined back (RFC 5545 3.1). */
const unfolded = (text: string) => text.replace(/\r?\n[ \t]/gu, "").split(/\r?\n/u);

/** Every VEVENT in the text, its alarms and other parts left out. One with no UID or start isn't an event and is skipped. */
export function parseEvents(text: string): ICalEvent[] {
  const events: ICalEvent[] = [];
  const open: string[] = [];
  let fields = new Map<string, ContentLine>();
  let lists: { EXDATE: ICalTime[]; RDATE: ICalAdded[] } = { EXDATE: [], RDATE: [] };
  for (const raw of unfolded(text)) {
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

/** A time an event is given: a date for an all-day event (its end is the day after its last day), or an instant, written
 * in UTC so every calendar app shows it in its own zone. */
export type ICalWrite = { date: string } | { instant: Date };

/** What a bot sets on an event it adds or changes. `""` removes a place or notes. */
export interface ICalChanges {
  title?: string;
  start?: ICalWrite;
  end?: ICalWrite;
  location?: string;
  notes?: string;
}

const escapeText = (value: string) => value.replace(/\r\n?/gu, "\n").replace(/[\\;,]/gu, (char) => `\\${char}`).replace(/\n/gu, "\\n");
/** A time in UTC to the second, as iCalendar and CalDAV write it. */
export const utcStamp = (time: Date) => time.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");
const timeLine = (name: string, time: ICalWrite) => ("date" in time ? `${name};VALUE=DATE:${time.date.replace(/-/gu, "")}` : `${name}:${utcStamp(time.instant)}`);

/** A content line folded at 75 octets (RFC 5545 3.1), never inside a character. */
function fold(line: string): string {
  const parts: string[] = [];
  let part = "";
  let size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > (parts.length ? 74 : 75)) {
      parts.push(part);
      part = "";
      size = 0;
    }
    part += char;
    size += bytes;
  }
  return [...parts, part].join("\r\n ");
}

/** The lines `changes` sets, in the order a calendar writes them. */
function changedLines(changes: ICalChanges): string[] {
  return [
    ...(changes.start ? [timeLine("DTSTART", changes.start)] : []),
    ...(changes.end ? [timeLine("DTEND", changes.end)] : []),
    ...(changes.title !== undefined ? [`SUMMARY:${escapeText(changes.title)}`] : []),
    ...(changes.location ? [`LOCATION:${escapeText(changes.location)}`] : []),
    ...(changes.notes ? [`DESCRIPTION:${escapeText(changes.notes)}`] : []),
  ];
}

/** What a new event needs. */
export type ICalNewEvent = ICalChanges & { title: string; start: ICalWrite; end: ICalWrite };

const calendarText = (lines: string[]) => `${lines.map(fold).join("\r\n")}\r\n`;

/** A new calendar object holding one event. */
export function writeEvent(uid: string, changes: ICalNewEvent, now: Date): string {
  return calendarText(["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OpenMausBot//iCloud Calendar//EN", "CALSCALE:GREGORIAN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${utcStamp(now)}`, `CREATED:${utcStamp(now)}`, `LAST-MODIFIED:${utcStamp(now)}`, "SEQUENCE:0", ...changedLines(changes), "END:VEVENT", "END:VCALENDAR"]);
}

/** Which properties each change replaces: a new end also drops a DURATION, a place Apple's map pin for the old one, and
 * notes their rich-text copy. */
const REPLACES: Record<keyof ICalChanges, string[]> = { title: ["SUMMARY"], start: ["DTSTART"], end: ["DTEND", "DURATION"], location: ["LOCATION", "X-APPLE-STRUCTURED-LOCATION"], notes: ["DESCRIPTION", "X-ALT-DESC"] };

/** The calendar object with `changes` made to its event `uid` (the series itself, not a changed repeat), every other line
 * kept as it was. Says why not when it has no such event, or when the times of a repeating event would change. */
export function editEvent(text: string, uid: string, changes: ICalChanges, now: Date): { text: string } | { problem: string } {
  const lines = unfolded(text).filter((line) => line !== "");
  // Each VEVENT with its own lines (not those of an alarm inside it), parsed once.
  const events: { own: { at: number; field: ContentLine }[] }[] = [];
  const open: string[] = [];
  for (const [at, raw] of lines.entries()) {
    const field = contentLine(raw);
    if (!field) continue;
    const inEvent = open.length === 2 && open[1] === "VEVENT";
    if (field.name === "BEGIN") {
      open.push(field.value.toUpperCase());
      if (open.length === 2 && open[1] === "VEVENT") events.push({ own: [] });
    } else if (field.name === "END") open.pop();
    else if (inEvent) events.at(-1)!.own.push({ at, field });
  }
  const ofUid = events.filter((event) => event.own.some(({ field }) => field.name === "UID" && field.value === uid));
  const series = ofUid.find((event) => !event.own.some(({ field }) => field.name === "RECURRENCE-ID"));
  if (!series) return { problem: `There is no event with uid ${uid} in this calendar any more. List the events again.` };
  // iCloud mails every invitee about a changed meeting, or refuses the change from one who was invited: a series whose
  // changed repeat has invitees is such a meeting too.
  if (ofUid.some((event) => event.own.some(({ field }) => field.name === "ATTENDEE"))) return { problem: "This event is a meeting with invitees, and changing it here could send them updates. Ask the person to change it in their calendar app." };
  const repeats = ofUid.length > 1 || series.own.some(({ field }) => ["RRULE", "RDATE", "EXDATE"].includes(field.name));
  if (repeats && (changes.start || changes.end)) return { problem: "This event repeats, and the times of a repeating event can't be changed here. Change its title, place or notes, or ask the person to move it in their calendar app." };
  const changed = Object.entries(changes).filter(([, value]) => value !== undefined).flatMap(([key]) => REPLACES[key as keyof ICalChanges]);
  const replaced = new Set([...changed, "DTSTAMP", "LAST-MODIFIED", "SEQUENCE"]);
  const sequence = Number(series.own.find(({ field }) => field.name === "SEQUENCE")?.field.value);
  const dropped = new Set(series.own.filter(({ field }) => replaced.has(field.name)).map(({ at }) => at));
  const added = [`DTSTAMP:${utcStamp(now)}`, `LAST-MODIFIED:${utcStamp(now)}`, `SEQUENCE:${Number.isInteger(sequence) && sequence >= 0 ? sequence + 1 : 1}`, ...changedLines(changes)];
  // The new lines go after the event's own last line, so an alarm inside it stays last.
  const after = series.own.map(({ at }) => at).filter((at) => !dropped.has(at)).at(-1)!;
  const edited = lines.flatMap((raw, at) => (dropped.has(at) ? [] : at === after ? [raw, ...added] : [raw]));
  return { text: calendarText(edited) };
}
