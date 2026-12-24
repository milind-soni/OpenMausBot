// What My Cloud's own page hears when it asks whether My Cloud sleeps (preload `home.power`, home-window.mjs `sleeping`),
// before it reconnects by itself. The answer is the gate's (cloud-power.mjs), an old "awake" read again first. A page whose
// person just woke My Cloud from it (`recent`) gets an old "asleep" read again too: a Cloud woken from its page is not woken
// through this app, so the word here can still say asleep for up to a minute. Whatever the page asks, the Admin's session is
// read for it at most once per ANSWER_GAP_MS; between, the last answer stands.
import { CONFIRM_FRESH_MS } from "./cloud-power.mjs";

export const ANSWER_GAP_MS = 15_000;

/** `mine()`: My Cloud is the place on screen. `power`: the gate. `word()`, `verifiedAt()`, `refresh()`: the session's. */
export function createPagePower({ now = Date.now, mine = () => false, power, word = () => null, verifiedAt = () => null, refresh = async () => {} }) {
  let last = null;
  return async function sleeping(recent = false) {
    if (!mine()) return false;
    if (last && now() - last.at < ANSWER_GAP_MS && !(recent && !last.recent && last.asleep)) return last.asleep;
    const at = now();
    try { await power.awakeNow?.(); } catch {}
    if (recent && power.asleep() && word()?.state === "asleep" && now() - (verifiedAt() ?? -Infinity) >= CONFIRM_FRESH_MS) {
      try { await refresh(); } catch {}
    }
    last = { at, recent, asleep: power.asleep() };
    return last.asleep;
  };
}
