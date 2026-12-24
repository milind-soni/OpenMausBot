/** What the person did not hear because they talked over it in a meeting call. */
export interface MeetingCutOff {
  /** The line being read, and its words up to that moment. */
  messageId?: string;
  heard?: string;
  /** Lines that were waiting to be read and never were. */
  unheard: string[];
}

const id = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,120}$/.test(value);

/** Null for anything else: a malformed note must not cost the person their spoken line. */
export function parseMeetingCutOff(value: unknown): MeetingCutOff | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { messageId, heard, unheard } = value as Record<string, unknown>;
  const cut: MeetingCutOff = {
    ...(id(messageId) ? { messageId, heard: typeof heard === "string" ? heard.slice(0, 600) : "" } : {}),
    unheard: Array.isArray(unheard) ? unheard.filter(id).slice(0, 20) : [],
  };
  return cut.messageId || cut.unheard.length ? cut : null;
}
