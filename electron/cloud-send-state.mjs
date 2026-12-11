// What main keeps of its sends to each Cloud (cloud-send.json), read back strictly: the send's memory between runs.

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outcomeOf = (value) => record(value) && Number.isSafeInteger(value.at) && record(value.result) ? value : null;
const COUNTED = ["bots", "updatedBots", "skills", "logins", "settings"];
/** What reached My Cloud from this computer, all sends together. */
export function countsOf(value) {
  const chats = record(value?.chats) ? value.chats : {};
  const whole = (count) => Number.isSafeInteger(count) && count > 0 ? count : 0;
  return { ...Object.fromEntries(COUNTED.map((key) => [key, whole(value?.[key])])), onePassword: value?.onePassword === true,
    chats: { conversations: whole(chats.conversations), messages: whole(chats.messages) } };
}
export const addCounts = (total, sent) => countsOf({ ...Object.fromEntries(COUNTED.map((key) => [key, total[key] + sent[key]])), onePassword: total.onePassword || sent.onePassword,
  chats: { conversations: total.chats.conversations + (sent.chats?.conversations ?? 0), messages: total.chats.messages + (sent.chats?.messages ?? 0) } });

/** The state main keeps in its own folder: per Cloud what was sent, the parts a copy left as My Cloud's own (`theirs`,
 * by item), what the person kept here, the bots a send made
 * there whose fields still wait to be recorded (`created`), the bots a send asked My Cloud to make and has not heard back
 * about (`creating`), the bots a copy made there that My Cloud has not yet kept as this computer's (`brought`), the sign-ins My Cloud took that this computer still holds
 * (`release`), the bot files a move put there (`files`, path to sha256), when a move last planned (`moved`), whether each automation a move carried was
 * on here (`on`), the conversations a move's check found whole (`verified`: this computer's newest row and row count
 * then, and how many rows My Cloud's manifest said it had), and those whose earlier rows My Cloud made its owner's
 * (`stamped`). */
export function parseSendState(value) {
  const clouds = {};
  if (record(value?.clouds)) {
    for (const [origin, entry] of Object.entries(value.clouds)) {
      if (!/^https?:\/\/[^/\s]+$/u.test(origin) || !record(entry)) continue;
      clouds[origin] = {
        sent: record(entry.sent) ? entry.sent : {},
        theirs: record(entry.theirs) ? Object.fromEntries(Object.entries(entry.theirs).filter(([, parts]) => Array.isArray(parts) && parts.every((part) => typeof part === "string"))) : {},
        off: record(entry.off) ? Object.fromEntries(Object.entries(entry.off).filter(([, why]) => why === "you" || why === "removed")) : {},
        dismissed: typeof entry.dismissed === "string" ? entry.dismissed : "",
        last: outcomeOf(entry.last),
        whole: outcomeOf(entry.whole),
        arrived: countsOf(entry.arrived),
        chats: record(entry.chats) ? Object.fromEntries(Object.entries(entry.chats).filter(([threadId, cursor]) => /^[\w-]{1,200}$/u.test(threadId)
          && (cursor === "removed" || (record(cursor) && Number.isSafeInteger(cursor.after) && typeof cursor.id === "string")))) : {},
        created: record(entry.created) ? Object.fromEntries(Object.entries(entry.created).filter(([key, on]) => key.startsWith("bot:") && on === true)) : {},
        creating: record(entry.creating) ? Object.fromEntries(Object.entries(entry.creating).filter(([key, on]) => key.startsWith("bot:") && on === true)) : {},
        brought: record(entry.brought) ? Object.fromEntries(Object.entries(entry.brought).filter(([key, on]) => key.startsWith("bot:") && on === true)) : {},
        release: Array.isArray(entry.release) ? entry.release.filter((held) => record(held) && typeof held.id === "string" && typeof held.digest === "string").slice(0, 200) : [],
        files: record(entry.files) ? Object.fromEntries(Object.entries(entry.files).filter(([path, sha]) => typeof sha === "string" && /^[a-f0-9]{64}$/u.test(sha) && path.length <= 4096)) : {},
        moved: Number.isSafeInteger(entry.moved) ? entry.moved : 0,
        on: record(entry.on) ? Object.fromEntries(Object.entries(entry.on).filter(([key, on]) => /^(?:routine|call|webhook|app-event):[\w-]{1,128}$/u.test(key) && typeof on === "boolean")) : {},
        verified: record(entry.verified) ? Object.fromEntries(Object.entries(entry.verified).filter(([threadId, seen]) => /^[\w-]{1,200}$/u.test(threadId) && record(seen)
          && typeof seen.newest === "string" && Number.isSafeInteger(seen.rows) && Number.isSafeInteger(seen.there))) : {},
        stamped: record(entry.stamped) ? Object.fromEntries(Object.entries(entry.stamped).filter(([threadId, on]) => /^[\w-]{1,200}$/u.test(threadId) && on === true)) : {},
      };
    }
  }
  return { v: 1, clouds };
}
