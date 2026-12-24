import { attachesToChrome } from "../browser-runtime.ts";
import { audienceBrowserSuffix } from "../browser/audience.ts";
import { RoomPreviews, sameBrowser } from "../browser/room-previews.ts";
import { builtInBrowserEnabled, type AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBrowserViewerRoutes, type BrowserViewerRouteDeps } from "../routes/browser-viewers.ts";
import { roomPreviewRoutes } from "../routes/room-previews.ts";
import type { Store } from "../store.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";
import type { createBrowserHost } from "./browser.ts";
import type { createCloudTeamHost } from "./cloud-team-host.ts";

type Browser = ReturnType<typeof createBrowserHost>;
type Integration = NonNullable<Awaited<ReturnType<Browser["browserIntegration"]>>>;

interface BrowserViewsDeps {
  team: boolean;
  viewer: Omit<BrowserViewerRouteDeps, "browser" | "current">;
  store: Pick<Store, "bot" | "groupByThread">;
  cfg: AppConfig;
  sessions: { isLive(id: string): boolean };
  visible(auth: RequestAuth): { group(id: string): boolean; bot(id: string): boolean; thread(id: string): boolean };
  groupSpeakers: ReadonlyMap<string, { botId: string }>;
  turnResourceOwners: ReadonlyMap<string, TurnOwner>;
  activeInternalGenerationByThread: ReadonlyMap<string, string>;
  turnResources: Pick<TurnResources, "owns">;
  teamHost: Pick<ReturnType<typeof createCloudTeamHost>, "roomBrowserAudience">;
  browser: Pick<Browser, "browserIntegration" | "currentBrowserSession" | "browserRuntime" | "browserFrame" |
    "temporaryBrowserSessions" | "usedBrowserSessions" | "usesMyChrome" | "usesMausBot">;
}

export function createBrowserViews(deps: BrowserViewsDeps) {
  const { team, store, cfg, sessions, groupSpeakers, turnResourceOwners, activeInternalGenerationByThread, turnResources, teamHost } = deps;
  const { browserIntegration, currentBrowserSession, browserRuntime, browserFrame, temporaryBrowserSessions, usedBrowserSessions, usesMyChrome, usesMausBot } = deps.browser;
  const roomPreviews = new RoomPreviews();
  const routes = [];
  if (team) routes.push(roomPreviewRoutes({
    previews: roomPreviews, speakers: () => groupSpeakers,
    match(auth, { groupId, threadId, botId }) {
      if (auth.kind !== "session" || !sessions.isLive(auth.session.id) || groupSpeakers.get(threadId)?.botId !== botId) return;
      const group = store.groupByThread(threadId), owner = turnResourceOwners.get(threadId);
      if (!group || group.id !== groupId || group.dm || !group.memberIds.includes(botId) || !owner || activeInternalGenerationByThread.get(threadId) !== owner.generation) return;
      const visible = deps.visible(auth);
      if (!visible.group(groupId) || !visible.bot(botId)) return;
      const audience = teamHost.roomBrowserAudience(groupId, threadId, id => visible.thread(id));
      const bot = store.bot(botId);
      if (!audience || !bot || bot.browser === false || bot.computer === "off" || !builtInBrowserEnabled(cfg) || usesMyChrome(bot.browserProfile) || usesMausBot(bot.browserProfile)) return;
      const session = bot.browserProfile === "guest" ? temporaryBrowserSessions.get(botId + audienceBrowserSuffix(audience)) : currentBrowserSession(botId, bot.browserProfile, audience);
      if (bot.browserProfile !== "guest" && !session?.endsWith(audienceBrowserSuffix(audience))) return;
      if (!session || browserRuntime.heldBy(session) || !turnResources.owns(`browser:${session}`, owner)) return;
      return { owner, session, audience };
    },
  }));
  routes.push(createBrowserViewerRoutes({
    ...deps.viewer,
    browser: async (botId, audience) => {
      const bot = store.bot(botId);
      if (!bot) return { status: 404, error: "no such bot" };
      if (!builtInBrowserEnabled(cfg) || bot.browser === false) return { status: 409, error: "Enable this bot's browser in its profile first." };
      const browser = await browserIntegration(bot.id, bot.browserProfile, undefined, audience);
      return browser ? { botId: bot.id, session: browser.session, spec: browser.spec } : { status: 503, error: "Install the browser first." };
    },
    current: (botId, session, auth, audience) => {
      const current = store.bot(botId);
      return !!current && current.browser !== false && builtInBrowserEnabled(cfg) && currentBrowserSession(current.id, current.browserProfile, audience) === session
        && (auth.kind !== "session" || (sessions.isLive(auth.session.id) && deps.visible(auth).bot(botId)));
    },
  }));

  function record(internalCapability: TurnOwner, botId: string, turnProfile: string | undefined, browser: Integration, result: unknown) {
    if (team && result && typeof result === "object" && !("isError" in result && result.isError) && !usesMyChrome(turnProfile) && !usesMausBot(turnProfile)) {
      const { session, spec } = browser, { threadId, generation } = internalCapability;
      const owner = turnResourceOwners.get(threadId), group = store.groupByThread(threadId);
      const audience = group && teamHost.roomBrowserAudience(group.id, threadId, () => true);
      if (owner?.generation === generation && audience && !attachesToChrome(spec.env) && sameBrowser(spec, usedBrowserSessions.get(session))) {
        roomPreviews.register(owner, { botId, session, audience, unchanged: () => sameBrowser(spec, usedBrowserSessions.get(session)),
          capture: () => browserRuntime.previewFrame(session, () => browserFrame(spec, session), spec, "room") });
      }
    }
  }
  return { routes, record };
}
