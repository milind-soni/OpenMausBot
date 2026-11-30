// The browser a Teach me recording watches: the one the person's own pane shows, reached through its daemon's DevTools
// relay. The host passes in the pieces index.ts owns; this module only turns a bot and conversation into that address.
import type { Audience } from "../audience.ts";
import { browserStreamPort } from "../browser-live.ts";
import { localDevToolsUrl } from "../browser-dialogs.ts";
import { relay, relayCommand } from "../browser-relay.ts";
import { builtInBrowserEnabled, type AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RecordingTarget } from "./recording.ts";

interface RecordingBrowserBot {
  id: string;
  browserProfile?: string;
  browser?: boolean;
}

export interface RecordingBrowserDeps {
  cfg: AppConfig;
  bot(botId: string): RecordingBrowserBot | null | undefined;
  audience(auth: RequestAuth, threadId: string): Audience | null;
  current(botId: string, session: string, auth: RequestAuth, audience: Audience): boolean;
  browser(botId: string, profile: string | undefined, audience: Audience | undefined): Promise<{ session: string; spec: { command: string; env: NodeJS.ProcessEnv } } | null>;
}

export function createRecordingBrowser(deps: RecordingBrowserDeps) {
  return {
    async open(auth: RequestAuth, botId: string, threadId: string): Promise<RecordingTarget & { url: string } | { error: string; status: number }> {
      const bot = deps.bot(botId);
      if (!bot) return { status: 404, error: "No such bot." };
      if (!builtInBrowserEnabled(deps.cfg) || bot.browser === false) return { status: 409, error: "Turn this bot's browser on in its profile first." };
      if (deps.cfg.browserEngine?.engine === "chrome") return { status: 409, error: "Teach me works with the default browser, not the new browser yet." };
      const audience = deps.audience(auth, threadId);
      if (!audience) return { status: 404, error: "No such conversation." };
      const browser = await deps.browser(bot.id, bot.browserProfile, audience).catch(() => null);
      if (!browser) return { status: 503, error: "Open this bot's browser first, then record." };
      const isCurrent = () => deps.audience(auth, threadId) === audience && deps.current(botId, browser.session, auth, audience);
      const changed = { status: 409, error: "This browser session changed. Reopen the browser panel." };
      if (!isCurrent()) return changed;
      const status = await relayCommand(browser.spec, browser.session, { action: "stream_status" }, 5_000).catch(() => null);
      if (!isCurrent()) return changed;
      if (!status || status.success !== true || !status.data || status.data.connected !== true) return { status: 409, error: "Open this bot's browser and the page to show first." };
      let port: number;
      try { port = browserStreamPort(status.data); } catch { return { status: 409, error: "The browser is still starting. Try again in a moment." }; }
      const answer = await relay(port, { action: "cdp_url" }, { timeoutMs: 5_000, maxBytes: 65_536 }).catch(() => null);
      if (!isCurrent()) return changed;
      const url = localDevToolsUrl(answer?.data?.cdpUrl);
      return url ? { url, session: browser.session, isCurrent } : { status: 503, error: "The browser did not share a recording connection." };
    },
  };
}
