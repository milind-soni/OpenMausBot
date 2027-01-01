import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  previewBrowserSignIn, rememberTeamSignIn, takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
} from "./lib/session";
import { readSharedSessionState } from "./lib/shared-session";
import { bootstrapBrand, productName } from "./lib/brand";
import { t } from "./lib/i18n";
import { loadPageLanguage } from "./lib/language-preference";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { applyChatWidth, readChatWidth } from "./lib/chat-width";
import { applyChatTextSize, readChatTextSize } from "./lib/chat-text-size";
import { applyFont, readFont } from "./lib/fonts";
import { applySoftwareRendering } from "./lib/software-rendering";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import { settleInterfaceMode } from "./lib/new-look";
import { BrowserSignInPage } from "./pair/BrowserSignInPage";
import { PairPage, TeamLeftPage } from "./pair/PairPage";
import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { HomeScreen, SignedOutAtHome } from "./components/HomeScreen";
import { PageBoundary } from "./components/PageBoundary";
import { PageFrame } from "./components/PageFrameBar";
import { endedBeforeReload, forgetEndedSession } from "./lib/session-ended";
import { forgetCachedInventory } from "./lib/connected-apps-cache";
import { signInGateShown } from "./lib/sign-in-gate";
import { startDesktopLaunchMarks } from "./lib/launch-marks";
import { serverFetch } from "./lib/relay-server";
import { startFirstSnapshot } from "./state/first-snapshot";
import { startStaleChunkGuard } from "./lib/stale-chunk";
import "./styles.css";

// Before first paint; settleInterfaceMode must run before applySkin writes omb-skin.
settleInterfaceMode();
applySkinChoice(readSkinChoice());
applyFont(readFont());
applySoftwareRendering();
applyChatWidth(readChatWidth());
applyChatTextSize(readChatTextSize());
startTheme();
const pageLanguage = loadPageLanguage();

// The app is its own chunk, so these pages don't parse it. Everywhere else its fetch starts now, alongside the session
// read, instead of after it. A failed fetch renders as a throw, so PageBoundary offers a reload.
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer", "/local-app"]);
// A chunk the server no longer serves (a redeploy mid-session) reloads the tab instead of leaving it on the error page.
startStaleChunkGuard();
const loadApp = () => import("./App").catch((error: unknown) => ({ default: (): never => { throw error; } }));
const withTheApp = !PAGES_WITHOUT_THE_APP.has(location.pathname);
// Asked before the app's scripts, so it isn't queued behind them on a browser's few connections per server.
if (withTheApp) startFirstSnapshot();
const appPage = withTheApp ? loadApp() : null;
if (appPage) startDesktopLaunchMarks();

/** A team's name as its server describes itself to anyone (the descriptor's label), null when it can't say. */
const teamName = () => serverFetch("/.well-known/openmausbot/environment").then((res) => res.json() as Promise<{ label?: unknown; capabilities?: { cloudTeam?: unknown } }>)
  .then((descriptor) => (descriptor.capabilities?.cloudTeam === true && typeof descriptor.label === "string" ? descriptor.label : null), () => null);

/** A page that stands in for the app in the desktop window (waking, signing in, pairing): it keeps the window frame's top
 * bar, so the places' tabs stay where the app's page had them. */
const framed = (page: React.ReactNode): React.ReactNode => <PageFrame>{page}</PageFrame>;

async function chooseRoot(): Promise<React.ReactNode> {
  const home = window.ogb?.home;
  await pageLanguage;
  if (location.pathname === "/home" && home) return framed(<HomeScreen bridge={home} manage={window.ogb?.cloudPlan?.manage} />);
  if (location.pathname === "/pair") {
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      return framed(preview ? <BrowserSignInPage credential={signIn} owner={preview.owner} team={preview.team} /> : <PairPage initialCode={null} reason={t("pair.browser.signInFailed")} />);
    }
    return framed(<PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />);
  }
  const session = await readSharedSessionState();
  if (session.kind === "unauthenticated") {
    forgetCachedInventory();
    if (session.errorKey === "serverError.auth.teamLeft" || session.error === TEAM_LEFT_REFUSAL) {
      signInGateShown("team_left");
      return framed(<TeamLeftPage team={await teamName()} />);
    }
    const ended = endedBeforeReload();
    signInGateShown(ended ? "session_ended" : "signed_out");
    const pair = (
      <PairPage
        initialCode={null}
        reason={ended ? t("pair.sessionEnded") : session.error}
        reasonKey={ended ? undefined : session.errorKey}
      />
    );
    return framed(home ? <SignedOutAtHome bridge={home} fallback={pair} /> : pair);
  }
  forgetEndedSession();
  if (session.kind === "session") rememberTeamSignIn(session.teamSignIn);
  if (session.kind === "loopback" && session.trust === "service") {
    signInGateShown("service_trust");
    return framed(<PairPage initialCode={null} reason={t("pair.serviceTrust")} />);
  }
  if (location.pathname === "/desktop-viewer") {
    const { DesktopViewer } = await import("./components/DesktopViewer");
    return <DesktopViewer />;
  }
  if (location.pathname === "/local-app") {
    const { LocalAppWindow } = await import("./local-app-window");
    return <LocalAppWindow id={new URLSearchParams(location.search).get("id") ?? ""} />;
  }
  const { default: App } = await (appPage ?? loadApp());
  void loadTheme();
  return <App />;
}

// The window is named before the brand file is asked for: the answer only ever renames it.
document.title = productName();
const root = createRoot(document.getElementById("root")!);
function draw(page: React.ReactNode) {
  root.render(<StrictMode><PageBoundary frameError={framed}>{page}</PageBoundary></StrictMode>);
}

function startupNotice(failed: boolean) {
  draw(framed(
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-app p-6 text-center text-sm text-ink">
      <p role={failed ? "alert" : "status"}>{t(failed ? "page.broken.title" : "cloudWork.longer")}</p>
      <button type="button" className="ui-button" onClick={() => location.reload()}>{t("page.broken.reload")}</button>
    </main>
  ));
}

const slowStart = setTimeout(() => startupNotice(false), 8_000);
void Promise.all([bootstrapBrand(), chooseRoot()]).then(([, page]) => {
  clearTimeout(slowStart);
  draw(page);
}, () => {
  clearTimeout(slowStart);
  startupNotice(true);
});
