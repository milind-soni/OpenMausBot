// Whether routine scripts run on this server at all. Set once at boot (host/routine-script-host.ts): on a Team Cloud a
// script run would act as the team, not as the member whose routine it is (their own apps, their browser), so a
// script is refused when it is saved there, and one that came with a routine fails where the person sees it.
let refused: string | null = null;

export const TEAM_CLOUD_SCRIPTS = "Routine scripts don't run on a Team Cloud yet. Remove the script, and the routine runs the AI on each tick.";

export function setScriptsRefused(text: string | null): void {
  refused = text;
}

/** Why scripts don't run here, or null when they do. */
export const scriptsRefused = (): string | null => refused;
