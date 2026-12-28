// On a server or a Cloud: which of the person's other places may run commands here ("Let my other places run commands
// on {server}"), kept in this place's own data folder as `bot-link-commands.json`. Work from another server or Cloud runs
// confined here until its place is named in it (far-side.ts); work from the person's computer never needs it.
//
// Security: off for every place until the person turns it on, on this place, for that place. Linking a place, or turning
// "My places work together" on, never writes here. A place is named by the key this place cut from the identity it was
// linked as (protocol.ts peerKey), so a place linked again as another identity starts with no grant.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";

const FILE = "bot-link-commands.json";
const KEY = /^[0-9a-f]{8}$/u;
const stored = z.object({ v: z.literal(1), places: z.record(z.string(), z.object({ at: z.number() })) });

export function createLinkGrants(deps: { dataDir: string; now?: () => number; log?(line: string): void }) {
  const file = join(deps.dataDir, FILE), now = deps.now ?? Date.now;
  const read = (): Record<string, { at: number }> => {
    try { const parsed = stored.safeParse(JSON.parse(readFileSync(file, "utf8"))); return parsed.success ? Object.fromEntries(Object.entries(parsed.data.places).filter(([key]) => KEY.test(key))) : {}; } catch { return {}; }
  };
  let places = read();
  const write = () => {
    try { if (Object.keys(places).length) writeFileAtomic(file, JSON.stringify({ v: 1, places }), { mode: 0o600 }); else rmSync(file, { force: true }); }
    catch (error) { deps.log?.(`bot link: the commands grants were not written down (${String(error)})`); throw error; }
  };
  return {
    /** The person let this place run commands here. */
    granted: (peer: string): boolean => Object.hasOwn(places, peer),
    /** Every place that may, by its key. */
    list: (): string[] => Object.keys(places),
    /** Turned on or off for one place. Nothing is kept unless it was written down. */
    set(peer: string, on: boolean): void {
      if (!KEY.test(peer) || Object.hasOwn(places, peer) === on) return;
      const before = places;
      places = { ...places };
      if (on) places[peer] = { at: now() }; else delete places[peer];
      try { write(); } catch (error) { places = before; throw error; }
    },
    /** A place's link ended: its grant ends with it, so the same place linked again asks again. It ends at once, in
     * memory, whatever the disk says. When the shorter list cannot be written down, the file goes instead, so a restart
     * reads no grant at all (every place asks again) rather than bringing this one back. */
    forget(peer: string): void {
      if (!Object.hasOwn(places, peer)) return;
      places = { ...places };
      delete places[peer];
      try { write(); } catch {
        try { rmSync(file, { force: true }); } catch (error) { deps.log?.(`bot link: the commands grants file could not be removed (${String(error)})`); }
      }
    },
  };
}

export type LinkGrants = ReturnType<typeof createLinkGrants>;
