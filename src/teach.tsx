import { StrictMode, useEffect, useState } from "react";
import { Flag, Loader2, Square } from "lucide-react";
import { createRoot } from "react-dom/client";
import { BotAvatar, type BotAvatarProps } from "./components/Avatar";
import { PageBoundary } from "./components/PageBoundary";
import { settleInterfaceMode } from "./lib/new-look";
import { t } from "./lib/i18n";
import { serverFetch } from "./lib/relay-server";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import "./styles.css";

type TaughtBot = BotAvatarProps["bot"] & { id: string };

async function loadBot(botId: string): Promise<TaughtBot | null> {
  try {
    const response = await serverFetch("/api/bots?messages=0");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bots: TaughtBot[] = (await response.json()).bots;
    const bot = bots.find((candidate) => candidate.id === botId);
    if (!bot) throw new Error("unknown bot");
    return bot;
  } catch (error) {
    console.warn(`[teach] no bot to show for ${botId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

const BAR = "flex h-screen w-screen items-center justify-between rounded-b-[14px] bg-black px-3 text-[12px] text-white";

function BotName({ bot }: { bot: TaughtBot }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <BotAvatar bot={bot} size={20} />
      <span className="truncate font-medium">{bot.name}</span>
    </span>
  );
}

/** Teach a skill: the bot live around the notch, its name to the left and the recording to the right. */
function Recording({ bot }: { bot: TaughtBot }) {
  const [seconds, setSeconds] = useState(0);
  const [marks, setMarks] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const button = "flex h-6 items-center justify-center gap-1 rounded-full bg-white/15 px-1.5 hover:bg-white/25";
  return (
    <div className={BAR}>
      <BotName bot={bot} />
      <span className="flex items-center gap-2 tabular-nums">
        <span className="size-2 animate-pulse rounded-full bg-[#ff453a]" aria-hidden="true" />
        <span aria-label={t("teach.recording")}>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
        <button type="button" aria-label={t("teach.mark")} title={t("teach.mark")} className={button} onClick={() => { window.notch?.mark(); setMarks((count) => count + 1); }}>
          <Flag size={11} aria-hidden="true" />
          {marks > 0 && <span>{marks}</span>}
        </button>
        <button type="button" aria-label={t("teach.stop")} title={t("teach.stop")} className={`${button} w-6`} onClick={() => window.notch?.stop()}>
          <Square size={10} fill="currentColor" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

/** A bot at work while the app is in the background: the whole bar opens its chat. */
function Working({ bot }: { bot: TaughtBot }) {
  return (
    <button type="button" className={`${BAR} text-left hover:bg-[#111]`} title={t("teach.openChat")} onClick={() => window.notch?.open()}>
      <BotName bot={bot} />
      <span className="flex items-center gap-1.5 text-white/80">
        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        {t("teach.working")}
      </span>
    </button>
  );
}

if (window.notch) {
  settleInterfaceMode();
  applySkinChoice(readSkinChoice());
  startTheme();
  document.documentElement.style.background = document.body.style.background = "transparent";
  const params = new URLSearchParams(location.search);
  const botId = params.get("bot") ?? "";
  void Promise.all([loadBot(botId), loadTheme()]).then(([bot]) => {
    if (!bot) return;
    createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary>{params.has("working") ? <Working bot={bot} /> : <Recording bot={bot} />}</PageBoundary></StrictMode>);
  });
} else {
  location.replace(`/${location.search}${location.hash}`);
}
