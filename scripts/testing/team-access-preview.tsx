// The whole app as one person of a Team Cloud sees it: scripts/verify-team-bot-access.ts sends every request as them.
// ?mode=simple|advanced and ?skin= pick the mode and the skin.
import { createRoot } from "react-dom/client";
import App from "../../src/App";
import { setAnalyticsEnabled, setEmailGateDone } from "../../src/lib/analytics";
import { setAdvancedMode } from "../../src/lib/interface-mode";
import { ADPLUG_CARD_NOTICE, GROK_MOVE_NOTICE, MODELGO_CARD_NOTICE, TEAMS_NOTICE, WHATS_NEW_NOTICE } from "../../src/lib/notices";
import { markSimpleModePromptSeen } from "../../src/lib/simple-mode-prompt";
import { applySkinChoice, SKIN_IDS, type SkinId } from "../../src/lib/skins";
import "../../src/styles.css";

const params = new URLSearchParams(location.search);
const skin = params.get("skin") ?? "daylight";
setAnalyticsEnabled(false);
setEmailGateDone("skipped");
markSimpleModePromptSeen();
localStorage.setItem(GROK_MOVE_NOTICE, "1");
localStorage.setItem(TEAMS_NOTICE, "1");
localStorage.setItem(WHATS_NEW_NOTICE, "1");
localStorage.setItem(MODELGO_CARD_NOTICE, "1");
localStorage.setItem(ADPLUG_CARD_NOTICE, "1");
setAdvancedMode(params.get("mode") === "advanced");
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "daylight");
createRoot(document.getElementById("root")!).render(<App />);
