import { createRoot } from "react-dom/client";
import App from "../../src/App";
import { setAnalyticsEnabled, setEmailGateDone } from "../../src/lib/analytics";
import { EDGE_PINS_KEY, setEdgePin } from "../../src/lib/edge-pull";
import { ADVANCED_MODE_KEY, setAdvancedMode } from "../../src/lib/interface-mode";
import { languageChoice, setLanguageChoice } from "../../src/lib/language-preference";
import { ADPLUG_CARD_NOTICE, CLOUD_OFFER_NOTICE, GROK_MOVE_NOTICE, MODELGO_CARD_NOTICE, STAR_NOTICE, TEAMS_NOTICE, WHATS_NEW_NOTICE } from "../../src/lib/notices";
import { markSimpleModePromptSeen } from "../../src/lib/simple-mode-prompt";
import { applySkin, applySkinChoice, readSkinChoice } from "../../src/lib/skins";
import "../../src/styles.css";

// This entry point is served only by the disposable verification launcher.
// The voice-latency harness opts in with ?ombVoiceProbe=1; the recorder in
// src/lib/voice-latency-probe stays inert without this sink.
if (new URLSearchParams(location.search).has("ombVoiceProbe")) {
  (window as typeof window & { __ombVoiceProbe?: unknown[] }).__ombVoiceProbe = [];
}
setAnalyticsEnabled(false);
// Tests use English accessibility names from the first render, including after a reload.
if (languageChoice() === null) setLanguageChoice("en");
// Every launch is a new browser, so it opens in Simple mode as a new install does, unless a test chose a mode first.
// ?onboarding=1 plays a brand-new install.
if (localStorage.getItem(ADVANCED_MODE_KEY) == null) setAdvancedMode(false);
// Simple on a desktop rests its sidebar as a rail of faces, pulled in from the window's edge: tests drive it kept open,
// as it was before, unless a test chose first.
if (localStorage.getItem(EDGE_PINS_KEY) == null) setEdgePin("left", true);
if (!new URLSearchParams(location.search).has("onboarding")) setEmailGateDone("skipped");
// Every launch is a new browser, so the once-per-browser Simple mode popup shows only with ?simpleModePrompt=1.
if (!new URLSearchParams(location.search).has("simpleModePrompt")) markSimpleModePromptSeen();
// The same for the once-per-person Move from Grok Bot popup, with ?grokMovePopup=1.
if (!new URLSearchParams(location.search).has("grokMovePopup")) localStorage.setItem(GROK_MOVE_NOTICE, "1");
// And for the once-per-person Teams What's new, with ?teamsPopup=1.
if (!new URLSearchParams(location.search).has("teamsPopup")) localStorage.setItem(TEAMS_NOTICE, "1");
// And for the once-per-person What's new (the new Cloud, Team and the sponsor's slides), with ?whatsNew=1.
if (!new URLSearchParams(location.search).has("whatsNew")) localStorage.setItem(WHATS_NEW_NOTICE, "1");
// And for the once-per-person ModelGo sponsor card, with ?modelgoCard=1: it sits over the sidebar's foot, where tests click.
if (!new URLSearchParams(location.search).has("modelgoCard")) localStorage.setItem(MODELGO_CARD_NOTICE, "1");
// And for the once-per-person AdPlug partner card, with ?adplugCard=1.
if (!new URLSearchParams(location.search).has("adplugCard")) localStorage.setItem(ADPLUG_CARD_NOTICE, "1");
// And for the once-per-desktop MausBot Cloud popup. ?cloudOffer=1 plays this computer's page in the desktop app for someone
// signed out of MausBot Cloud (the popup due); ?cloudOffer=seen the same page with it closed before. The offer is a
// stand-in for the Admin's public config, in its shape.
const cloudOffer = new URLSearchParams(location.search).get("cloudOffer");
if (cloudOffer !== "1") localStorage.setItem(CLOUD_OFFER_NOTICE, "1");
else localStorage.removeItem(CLOUD_OFFER_NOTICE);
if (cloudOffer) {
  // Each load is a new launch of the app, with the star card closed before, so nothing but the popup is due.
  sessionStorage.removeItem("omb.launch.notice");
  localStorage.setItem(STAR_NOTICE, "1");
  installDesktopStandIn(cloudOffer === "seen" ? [CLOUD_OFFER_NOTICE] : []);
}
applySkinChoice(readSkinChoice());
// For a test's screenshots in each theme: a bundled page (OMB_PREVIEW_BUNDLE) serves no source module to import.
Object.assign(window, { __ombApplySkin: applySkin });
createRoot(document.getElementById("root")!).render(<App />);

function installDesktopStandIn(seen: string[]) {
  const credit = (usd: number) => ({ cpus: 1, memoryMb: 1024, diskGb: 10, maxDiskGb: 10, computers: 1, computerHours: 10, voiceCharacters: 1, claudeCreditUsdPerMonth: usd, claudeCreditFirstMonthOnly: true as const });
  const offer = { plans: [{ tier: "starter", label: "Starter", amount: 1500, allowances: credit(3) }, { tier: "pro", label: "Pro", amount: 4900, allowances: credit(5) },
    { tier: "max", label: "Max", amount: 9900, allowances: credit(10) }, { tier: "team", label: "Team", amount: 4000 }], recommended: "pro", refundDays: 14 };
  const account = { status: "signed-out" as const };
  Object.assign(window, { ogb: {
    remoteClient: { active: false, state: async () => ({ active: false }) },
    cloudAccount: { state: async () => account, onState: () => () => {}, offer: async () => offer },
    desktopNotices: { state: async () => ({ seen, cloud: true }), seen: async () => {} },
  } });
}
