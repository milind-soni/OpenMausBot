// A bot a send made on My Cloud, and what proves what it was made with (cloud-send-parts.mjs guardCopy). Right after
// `POST /api/bots` the send reads the bot back; a copy asks My Cloud to keep what it made the bot with
// (server/cloud-copy-made.ts, `made`), so a copy cut before that read, or before the bot's fields went, still knows on the
// next copy which fields nobody changed there since: those it completes, the rest it leaves as My Cloud's and names.
import { prove } from "./cloud-send-parts.mjs";

/**
 * @param {{ entry(origin: string): any, persist(): void, scoped(route: string): string, parse(value: unknown): any }} deps
 */
export function createMadeProof({ entry, persist, scoped, parse }) {
  async function read(session, key, move) {
    const answer = await session.call("GET", scoped(`/api/cloud-send?item=${encodeURIComponent(key)}${move ? "&move=1" : ""}`)).catch(() => null);
    return answer?.ok ? parse(answer.body)?.items.find((item) => item.key === key) ?? null : null;
  }

  /** Proof of what My Cloud made the bot with, for the parts that have none yet: its own record of it when it kept one,
   * else what it holds right after it made the bot. A Cloud that does not answer for a bot nobody used gives none. */
  function proveMade(origin, item, fresh) {
    const kept = entry(origin), had = kept.proof?.[item.key] ?? {};
    const made = item.made ?? (fresh ? item.parts : null);
    if (!made) return false;
    const missing = Object.keys(made).filter((part) => had[part] === undefined);
    if (!missing.length) return false;
    prove(kept, null, { key: item.key, kind: "bot" }, { parts: made }, missing);
    return true;
  }

  /** Right after the send made the bot. */
  async function madeAs(ctx, key) {
    const item = await read(ctx.session, key, ctx.move);
    if (item && proveMade(ctx.origin, item, true)) persist();
  }

  /** Before a copy plans: each bot this computer made there that is not all proved yet is read back once. Its fields
   * that are still as My Cloud made it are proved, so they go; and one My Cloud holds and leaves out of its summary (nobody
   * used it there yet) is planned like any bot on both sides, so its fields are not left behind. One gone from My Cloud
   * stays gone. */
  async function completeMade(session, origin, mine, theirs, move) {
    const kept = entry(origin), listed = new Set(theirs.items.map((item) => item.key));
    const here = new Map((mine?.items ?? []).map((item) => [item.key, item]));
    let changed = false;
    for (const key of Object.keys(kept.created ?? {})) {
      const id = key.slice("bot:".length), held = (theirs.held ?? []).includes(id);
      if (!here.has(key) || (!listed.has(key) && !held)) continue;
      const proved = kept.proof?.[key] ?? {};
      if (listed.has(key) && Object.keys(here.get(key).parts).every((part) => proved[part] !== undefined)) continue;
      const item = await read(session, key, move);
      if (!item) continue;
      if (proveMade(origin, item, false)) changed = true;
      if (!listed.has(key)) {
        const { made: _made, ...plain } = item;
        theirs.items.push(plain);
        theirs.held = theirs.held.filter((other) => other !== id);
      }
    }
    if (changed) persist();
  }

  return { madeAs, completeMade };
}
