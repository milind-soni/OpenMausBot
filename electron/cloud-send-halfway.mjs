// The copies a move of chosen bots (bot-move-main.mjs) made on My Cloud while it has not arrived there. Each is written
// down as the move makes it (`made`), so a bot My Cloud had before, or one a person copied there, is never one of these.
// When the move stops, such a copy becomes the line that says the bot lives on this computer (`line`): hidden, no turns,
// and what the bot's next move there holds as coming back and brings up to date (server/bot-moves.ts). Once the bot
// arrived the mark goes (`forget`); a copy or a move of everything takes the bot there on purpose, so a line of its own
// making is a bot again first (`lift`). A copy (cloud-copy.mjs) lifts any line that says the bot lives on this computer,
// as nothing would show what it writes into one: the bot came back here, and a move of everything that would have held
// that line never ran, or stopped.
//
// Per Cloud and by bot: `{}` made, `{ team }` being made this computer's line (`team`: this computer, as My Cloud names
// it), `{ team, refused: true }` My Cloud answered that it won't take it for that, as when the bot there is another one's
// by now, `{ team, line: true }` that line. A refusal is not kept across a restart: it is asked again.
import { createHash } from "node:crypto";

const ID = /^[\w-]{1,128}$/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const route = (id) => `/api/bot-moves/${id}`;

/** What a line on My Cloud names this computer, by what its server says of itself (one-home-main.mjs `installationOf`);
 * null when it does not say who it is. */
export const lineTeam = (environment) => (typeof environment?.environmentId === "string" && environment.environmentId
  ? `computer-${createHash("sha256").update(`openmausbot-installation:${environment.environmentId}`).digest("base64url")}` : null);

export function parseHalfway(value) {
  return Object.fromEntries(Object.entries(record(value) ? value : {}).filter(([id, mark]) => ID.test(id) && record(mark)).slice(0, 1000)
    .map(([id, mark]) => [id, typeof mark.team === "string" && ID.test(mark.team) ? { team: mark.team, ...(mark.line === true ? { line: true } : {}) } : {}]));
}

/**
 * @param {{ entry(origin: string): any, persist(): void, open(): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ status: number, ok: boolean, body: any }>, close(): Promise<void> }> }} deps
 */
export function createHalfway({ entry, persist, open }) {
  const marks = (origin) => (entry(origin).halfway ??= {});
  const set = (origin, id, mark) => { if (mark) marks(origin)[id] = mark; else delete marks(origin)[id]; persist(); };

  return {
    marks: (origin) => structuredClone(marks(origin)),
    made: (origin, id) => set(origin, id, {}),
    forget: (origin, ids) => { for (const id of ids) if (marks(origin)[id]) set(origin, id, null); },
    /** Makes each of these copies the line of this computer (`team`); the ids My Cloud has not taken that for yet. All
     * are held before the first is a line: a room all of whose bots go stays as it is. The hold lapses, so a copy left
     * held half-way is a bot again rather than on its way for good. */
    async line(origin, ids, team) {
      const left = ids.filter((id) => marks(origin)[id] && !marks(origin)[id].line);
      if (!left.length) return [];
      for (const id of left) if (marks(origin)[id].refused) set(origin, id, { team: team.id });
      const session = await open(), held = [], waiting = [];
      const ask = (method, id, body) => session.call(method, route(id), body).catch(() => ({ ok: false, status: 0, body: null }));
      // One in the middle of a reply (409 `busy`) is asked again, like one that gave no answer.
      const refused = (id, { status, body }) => { if (!body?.busy && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)) set(origin, id, { team: team.id, refused: true }); };
      try {
        for (const id of left) {
          const seen = await ask("GET", id), there = seen.body?.movedTo;
          // Gone from My Cloud, or a line or hold of another place: nothing of this move's is left there.
          if (seen.status === 404 || (seen.ok && there && (there.team?.id !== team.id || there.back))) { set(origin, id, null); continue; }
          if (!seen.ok) { waiting.push(id); continue; }
          if (there?.state === "moved") { set(origin, id, { team: team.id, line: true }); continue; }
          set(origin, id, { team: team.id });
          const answer = await ask("POST", id, { v: 1, state: "moving", team, lapse: true });
          if (!answer.ok) refused(id, answer);
          (answer.ok ? held : waiting).push(id);
        }
        for (const id of held) {
          const kept = await ask("POST", id, { v: 1, state: "moved", team });
          if (kept.ok) { set(origin, id, { team: team.id, line: true }); continue; }
          refused(id, kept);
          waiting.push(id);
        }
      } finally { await session.close().catch(() => {}); }
      return waiting;
    },
    /** These bots go there on purpose now: what a stopped move left of each is a bot again, unless a move of everything
     * already holds that line as coming back (one-home-lines.mjs), which it makes live, or lets go of, itself. `copy`: this
     * computer as a line names it (`team`), and the bots that live here and have a line there (`live`): theirs are lifted
     * too, whoever made them, but never one that names another place, nor one of a bot that is not live here. The first
     * answer that does not say so, or null. */
    async lift(origin, ids, session, copy = null) {
      for (const id of ids) {
        const mark = marks(origin)[id];
        if (!mark) {
          if (!copy?.team || !copy.live.has(id)) continue;
          const seen = await session.call("GET", route(id)), line = seen.body?.movedTo;
          if (!seen.ok && seen.status !== 404) return seen;
          if (!seen.ok || line?.state !== "moved" || line.back === true || line.team?.id !== copy.team) continue;
          const answer = await session.call("POST", route(id), { v: 1, state: "back", team: { id: copy.team, name: "this computer" } });
          if (!answer.ok && answer.status !== 404 && answer.status !== 409) return answer;
          continue;
        }
        if (mark.team) {
          const seen = await session.call("GET", route(id));
          if (!seen.ok && seen.status !== 404) return seen;
          if (seen.body?.movedTo?.back === true) { set(origin, id, null); continue; }
          const answer = await session.call("POST", route(id), { v: 1, state: "back", team: { id: mark.team, name: "this computer" } });
          // Refused (409): the line names another place by now, and is that place's.
          if (!answer.ok && answer.status !== 404 && answer.status !== 409) return answer;
        }
        set(origin, id, null);
      }
      return null;
    },
  };
}
