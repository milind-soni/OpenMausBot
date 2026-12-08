import { StrictMode, useEffect, useState } from "react";
import { Square } from "lucide-react";
import { createRoot } from "react-dom/client";
import { BotAvatar, type BotAvatarProps } from "./components/Avatar";
import { PageBoundary } from "./components/PageBoundary";
import { settleInterfaceMode } from "./lib/new-look";
import { t } from "./lib/i18n";
import { serverFetch } from "./lib/relay-server";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import "./styles.css";

type FollowedBot = BotAvatarProps["bot"] & { id: string };

async function loadBot(botId: string): Promise<FollowedBot | null> {
  try {
    const response = await serverFetch("/api/bots?messages=0");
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

/** Teach a skill: the bot live around the notch, its name to the left and the recording to the right. */
function Notch({ bot }: { bot: FollowedBot }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="flex h-screen w-screen items-center justify-between rounded-b-[14px] bg-black px-3 text-[12px] text-white">
      <span className="flex min-w-0 items-center gap-1.5">
        <BotAvatar bot={bot} size={20} />
        <span className="truncate font-medium">{bot.name}</span>
      </span>
      <span className="flex items-center gap-2 tabular-nums">
        <span className="size-2 animate-pulse rounded-full bg-[#ff453a]" aria-hidden="true" />
        <span aria-label={t("teach.recording")}>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
        <button
          type="button"
          aria-label={t("teach.stop")}
          title={t("teach.stop")}
          onClick={() => window.follow?.report("stop")}
          className="grid size-6 place-items-center rounded-full bg-white/15 hover:bg-white/25"
        >
          <Square size={10} fill="currentColor" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

if (window.follow) {
  settleInterfaceMode();
  applySkinChoice(readSkinChoice());
  startTheme();
  document.documentElement.style.background = document.body.style.background = "transparent";
  const params = new URLSearchParams(location.search);
  const botId = params.get("bot") ?? "";
  void Promise.all([loadBot(botId), loadTheme()]).then(([bot]) => {
    if (!bot) return;
    createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary>{params.has("notch") ? <Notch bot={bot} /> : <BotAvatar bot={bot} size={56} />}</PageBoundary></StrictMode>);
  });
} else {
  location.replace(`/${location.search}${location.hash}`);
}
