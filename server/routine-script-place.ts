// Team Cloud scripts cannot inherit a member's app, browser or AI authority.
let refused: string | null = null;

export const TEAM_CLOUD_SCRIPTS = "Team Cloud supports only event scripts without tools, network access or AI sends.";

export function setScriptsRefused(text: string | null): void {
  refused = text;
}

export const scriptsRefused = (): string | null => refused;
