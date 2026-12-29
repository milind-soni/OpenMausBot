// A webhook whose maker may no longer have it run: it is off at once, its runs end, and it stays off until someone turns
// it on, as a routine does (routine-barred.ts). webhooks.ts says which those are; this switches them off, also when the
// disk can't be written.
interface MadeWebhook { id: string; name: string; botId: string; enabled: boolean; updatedAt: number; maker?: string }

export interface WebhookSwitchOffDeps<T> {
  now(): number;
  emit(trigger: T): void;
  /** Ends the unfinished runs of these webhooks, the one going on now included. */
  endRuns(ids: readonly string[]): void;
  /** Throws when webhooks.json could not be written. */
  save(): void;
}

export function createWebhookSwitchOff<T extends MadeWebhook>(deps: WebhookSwitchOffDeps<T>) {
  /** Some are off here that the file may still have on. */
  let unsaved = false;
  /** Those that were on when their maker left, for the request that gets the leave saved to name. */
  const wereOn = new Set<string>();
  const switchOff = (triggers: readonly T[]): void => {
    unsaved = true;
    for (const trigger of triggers) {
      Object.assign(trigger, { enabled: false, updatedAt: Math.max(deps.now(), trigger.updatedAt + 1) });
      deps.emit(trigger);
    }
    try {
      if (triggers.length) deps.endRuns(triggers.map(({ id }) => id));
    } finally {
      deps.save();
      unsaved = false;
    }
  };
  return {
    /** What a pass found. What could not be saved is tried again by the next one, and holds up nothing else. */
    pass(triggers: readonly T[]): void {
      if (!triggers.length && !unsaved) return;
      try {
        switchOff(triggers);
      } catch (error) {
        console.error(`webhooks: switching some off was not saved: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** Someone left the team: what they made is off and nobody's. Returns what was on. Throws when that is not saved: it is
     * off here all the same, and theirs until the next request to finish the leave saves it. */
    left(person: string, webhooks: readonly T[], deleted: readonly T[]): Array<{ id: string; name: string; botId: string }> {
      const theirs = webhooks.filter(({ maker }) => maker === person), gone = deleted.filter(({ maker }) => maker === person);
      if (!theirs.length && !gone.length) return [];
      for (const { id, enabled } of theirs) if (enabled) wereOn.add(id);
      for (const trigger of gone) trigger.enabled = false;
      switchOff(theirs);
      for (const trigger of [...theirs, ...gone]) delete trigger.maker;
      try {
        deps.save();
      } catch (error) {
        for (const trigger of [...theirs, ...gone]) trigger.maker = person;
        throw error;
      }
      return theirs.filter(({ id }) => wereOn.delete(id)).map(({ id, name, botId }) => ({ id, name, botId }));
    },
  };
}
