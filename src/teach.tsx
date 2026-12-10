import { StrictMode, useEffect, useState } from "react";
import { Check, Flag, Loader2, Pause, Play, Square, X } from "lucide-react";
import { offersSkillCommand } from "../shared/skill-command";
import { createRoot } from "react-dom/client";
import { BotAvatar, type BotAvatarProps } from "./components/Avatar";
import { PageBoundary } from "./components/PageBoundary";
import { settleInterfaceMode } from "./lib/new-look";
import { t } from "./lib/i18n";
import { randomUuid } from "./lib/random-uuid";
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
const PILL = "flex h-6 items-center justify-center gap-1 rounded-full bg-white/15 px-1.5 hover:bg-white/25 disabled:opacity-40";

function BotName({ bot }: { bot: TaughtBot }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <BotAvatar bot={bot} size={20} />
      <span className="truncate font-medium">{bot.name}</span>
    </span>
  );
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** Teach a skill: the bot live around the notch, its name to the left and the recording to the right. */
function Recording({ bot }: { bot: TaughtBot }) {
  const [seconds, setSeconds] = useState(0);
  const [marks, setMarks] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const timer = setInterval(() => setSeconds((count) => count + 1), 1000);
    return () => clearInterval(timer);
  }, [paused]);
  const pauseLabel = t(paused ? "teach.resume" : "teach.pause");
  return (
    <div className={BAR}>
      <BotName bot={bot} />
      <span className="flex items-center gap-2 tabular-nums">
        <span className={paused ? "size-2 rounded-full bg-white/50" : "size-2 animate-pulse rounded-full bg-[#ff453a]"} aria-hidden="true" />
        <span aria-label={t(paused ? "teach.paused" : "teach.recording")}>{paused ? t("teach.paused") : clock(seconds)}</span>
        <button type="button" aria-label={t("teach.mark")} title={t("teach.mark")} className={PILL} disabled={paused} onClick={() => { window.notch?.mark(); setMarks((count) => count + 1); }}>
          <Flag size={11} aria-hidden="true" />
          {marks > 0 && <span>{marks}</span>}
        </button>
        <button type="button" aria-label={pauseLabel} title={pauseLabel} className={`${PILL} w-6`} onClick={() => { window.notch?.pause(); setPaused((was) => !was); }}>
          {paused ? <Play size={10} fill="currentColor" aria-hidden="true" /> : <Pause size={10} fill="currentColor" aria-hidden="true" />}
        </button>
        <button type="button" aria-label={t("teach.stop")} title={t("teach.stop")} className={`${PILL} w-6`} onClick={() => window.notch?.stop()}>
          <Square size={10} fill="currentColor" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

/** While the app is in the background: a conversation waiting on the person, just done, or at work. The bar opens it. */
function Status({ bot, kind, more, preview }: { bot: TaughtBot; kind: string; more: number; preview: string }) {
  return (
    <button type="button" className={`${BAR} gap-3 text-left hover:bg-[#111]`} title={t("teach.openChat")} onClick={() => window.notch?.open()}>
      <BotName bot={bot} />
      <span className="flex min-w-0 items-center gap-1.5 text-white/80">
        {kind === "needs-you" && <span className="size-2 shrink-0 rounded-full bg-[#ff9f0a]" aria-hidden="true" />}
        {kind === "done" && <Check size={12} className="shrink-0 text-[#30d158]" aria-hidden="true" />}
        {kind === "working" && <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />}
        <span className={kind === "needs-you" ? "shrink-0 text-[#ff9f0a]" : "shrink-0"}>{t(kind === "needs-you" ? "teach.needsYou" : kind === "done" ? "teach.done" : "teach.working")}</span>
        {preview && <span className="truncate text-white/60">{preview}</span>}
        {more > 0 && <span className="shrink-0 rounded-full bg-white/15 px-1.5" aria-label={t("teach.more", { count: more })}>+{more}</span>}
      </span>
    </button>
  );
}

type Skill = { name: string; description: string };

/** ⌃⌥R: the bot's skills under the notch. Picking one sends `/name` to the conversation, as typing it would. */
function Picker({ bot, threadId }: { bot: TaughtBot; threadId: string }) {
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void serverFetch(`/api/bots/${encodeURIComponent(bot.id)}/skills?threadId=${encodeURIComponent(threadId)}`)
      .then((response) => (response.ok ? response.json() : { skills: [] }))
      .then((body: { skills?: Array<{ name?: unknown; description?: unknown; enabled?: unknown }> }) => setSkills((body.skills ?? []).flatMap((skill) =>
        skill.enabled === true && typeof skill.name === "string" && offersSkillCommand(skill.name)
          ? [{ name: skill.name, description: typeof skill.description === "string" ? skill.description : "" }] : [])))
      .catch(() => setSkills([]));
  }, [bot.id, threadId]);
  const run = async (name: string) => {
    setSending(name);
    setFailed(false);
    try {
      const response = await serverFetch(`/api/bots/${encodeURIComponent(bot.id)}/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `/${name}`, threadId, sendId: randomUuid() }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      window.notch?.close();
    } catch {
      setSending(null);
      setFailed(true);
    }
  };
  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden rounded-[14px] bg-black text-[12px] text-white">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
        <span className="flex min-w-0 items-center gap-1.5"><BotAvatar bot={bot} size={18} /><span className="truncate font-medium">{t("teach.pick.title", { name: bot.name ?? "" })}</span></span>
        <button type="button" aria-label={t("teach.pick.close")} title={t("teach.pick.close")} className={`${PILL} w-6`} onClick={() => window.notch?.close()}><X size={11} aria-hidden="true" /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {skills === null && <div className="flex justify-center p-4"><Loader2 size={14} className="animate-spin text-white/60" aria-hidden="true" /></div>}
        {skills?.length === 0 && <p className="p-3 text-white/60">{t("teach.pick.empty")}</p>}
        {skills?.map((skill) => (
          <button key={skill.name} type="button" disabled={sending !== null} onClick={() => void run(skill.name)}
            className="flex w-full flex-col items-start gap-0.5 rounded-[10px] px-2.5 py-2 text-left hover:bg-white/10 disabled:opacity-50">
            <span className="flex items-center gap-1.5 font-medium">/{skill.name}{sending === skill.name && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}</span>
            {skill.description && <span className="line-clamp-2 text-white/60">{skill.description}</span>}
          </button>
        ))}
      </div>
      {failed && <p role="alert" className="border-t border-white/10 px-3 py-2 text-[#ff453a]">{t("teach.pick.failed")}</p>}
    </div>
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
    createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary>{params.has("pick")
      ? <Picker bot={bot} threadId={params.get("thread") ?? ""} />
      : params.has("status")
        ? <Status bot={bot} kind={params.get("status") ?? ""} more={Number(params.get("more")) || 0} preview={params.get("preview") ?? ""} />
        : <Recording bot={bot} />}</PageBoundary></StrictMode>);
  });
} else {
  location.replace(`/${location.search}${location.hash}`);
}
