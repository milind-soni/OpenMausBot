/** Browsers closing after a switch. The next one of a session, and a sign-out, wait until the old one is really gone:
 * agent-browser's shares its name, and a sign-out deletes the profile of the browser not chosen. */
export function browserRetirement<Spec>(deps: {
  close(session: string, spec: Spec): Promise<boolean>;
  /** Brave was chosen, and installed or removed since. */
  braveMoved(): boolean;
  anyOpen(): boolean;
  switchBrowser(): void;
}) {
  const retiring = new Map<string, { spec: Spec; closed: Promise<boolean> }>();
  function retire(session: string, spec: Spec): void {
    const entry = { spec, closed: deps.close(session, spec).catch(() => false).then((closed) => {
      if (!closed) console.warn(`browser ${session}: could not close it after the browser engine changed`);
      else if (retiring.get(session) === entry) retiring.delete(session);
      return closed;
    }) };
    retiring.set(session, entry);
  }
  /** `sameName`: the next browser cannot run beside an old one that does not close, so it is refused after another try. */
  async function settled(session: string, sameName: boolean): Promise<void> {
    if (deps.braveMoved() && !retiring.size && !deps.anyOpen()) deps.switchBrowser();
    const entry = retiring.get(session);
    if (!entry || await entry.closed || !sameName) return;
    if (retiring.get(session) === entry) retire(session, entry.spec);
    if (await (retiring.get(session)?.closed ?? true)) return;
    throw new Error("The browser used before the switch is still closing. Try again in a moment.");
  }
  return { retire, settled };
}
