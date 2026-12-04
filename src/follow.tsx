import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BotAvatar, type BotAvatarProps } from "./components/Avatar";
import { PageBoundary } from "./components/PageBoundary";
import { applyFont, readFont } from "./lib/fonts";
import { settleInterfaceMode } from "./lib/new-look";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import "./styles.css";

type FollowedBot = BotAvatarProps["bot"] & { id: string };

// A refused or failed fetch (a signed-out My Cloud session) renders nothing: this window must never show a sign-in form.
async function loadBot(botId: string): Promise<FollowedBot | null> {
  try {
    const response = await fetch("/api/bots?messages=0");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bots: FollowedBot[] = (await response.json()).bots;
    const bot = bots.find((candidate) => candidate.id === botId);
    if (!bot) throw new Error("unknown bot");
    return bot;
  } catch (error) {
    console.warn(`[follow] no bot to show for ${botId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// Only the follower window's preload gives this page a `follow` bridge; anywhere else this address is the app.
if (window.follow) {
  settleInterfaceMode();
  applySkinChoice(readSkinChoice());
  applyFont(readFont());
  startTheme();
  document.documentElement.style.background = document.body.style.background = "transparent";
  const botId = new URLSearchParams(location.search).get("bot") ?? "";
  void Promise.all([loadBot(botId), loadTheme()]).then(([bot]) => {
    if (!bot) return;
    createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary><BotAvatar bot={bot} size={56} /></PageBoundary></StrictMode>);
  });
} else {
  location.replace(`/${location.search}${location.hash}`);
}
