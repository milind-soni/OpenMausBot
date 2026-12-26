interface Retired<Spec> { session: string; spec: Spec; closed: Promise<boolean> }

/** Browsers closing after a switch. The next one of a session, and a sign-out, wait until the old ones are really gone:
 * agent-browser's shares its name, and a sign-out deletes the profile of the browser not chosen. */
export function browserRetirement<Spec>(deps: {
  close(session: string, spec: Spec): Promise<boolean>;
  /** Brave was chosen, and installed or removed since. */
  braveMoved(): boolean;
  anyOpen(): boolean;
  switchBrowser(): void;
}) {
  const retiring = new Set<Retired<Spec>>();
  /** Sign-outs under way: one may start and stop its browser, so the session's other calls wait for it. */
  const signingOut = new Map<string, Promise<unknown>>();
  const of = (session: string) => [...retiring].filter((entry) => entry.session === session);

  function close(entry: Retired<Spec>): Promise<boolean> {
    const now = () => deps.close(entry.session, entry.spec);
    entry.closed = (signingOut.get(entry.session)?.then(now) ?? now()).catch(() => false).then((closed) => {
      if (closed) retiring.delete(entry);
      else console.warn(`browser ${entry.session}: could not close it after the browser engine changed`);
      return closed;
    });
    return entry.closed;
  }
  /** A failed close is tried once more, by one of the callers waiting for it. */
  async function closedAtLast(entry: Retired<Spec>): Promise<boolean> {
    const first = entry.closed;
    return await first || (entry.closed === first ? close(entry) : entry.closed);
  }
  function retire(session: string, spec: Spec): void {
    const entry: Retired<Spec> = { session, spec, closed: Promise.resolve(false) };
    retiring.add(entry);
    void close(entry);
  }
  async function followBrave(): Promise<void> {
    if (!deps.braveMoved() || deps.anyOpen()) return;
    await Promise.all([...retiring].map(closedAtLast));
    if (deps.braveMoved() && !retiring.size && !deps.anyOpen()) deps.switchBrowser();
  }
  /** `sharesName`: the next browser cannot run beside an old one that does not close, so it is refused. Settings can
   * change while this waits, so it is asked again, and its last answer returned. */
  async function settled(session: string, sharesName: () => boolean): Promise<boolean> {
    await followBrave();
    for (;;) {
      if (sharesName()) await signingOut.get(session);
      const shares = sharesName(), waited = of(session);
      const closed = await Promise.all(waited.map((entry) => shares ? closedAtLast(entry) : entry.closed));
      if (shares && closed.includes(false) && sharesName()) throw new Error("The browser used before the switch is still closing. Try again in a moment.");
      if (sharesName() === shares && !(shares && signingOut.has(session)) && of(session).every((entry) => waited.includes(entry))) return shares;
    }
  }
  /** Runs a sign-out once the session's old browsers are gone, and keeps the session's other calls away until it ends. */
  async function signOut<T>(session: string, work: () => Promise<T>): Promise<T> {
    await settled(session, () => true);
    const run = work();
    const ended = run.then(() => undefined, () => undefined);
    signingOut.set(session, ended);
    try { return await run; }
    finally { if (signingOut.get(session) === ended) signingOut.delete(session); }
  }
  return { retire, settled, signOut };
}
