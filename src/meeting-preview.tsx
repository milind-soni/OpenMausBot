// Dev-only pictures of a room meeting's stage, served at /meeting-preview.html; not in the packaged app. It mounts the
// real stage over fixed data, with no server, microphone or voice behind it.
// ?state=listening|speaking|decision&skin=midnight|daylight&lang=de
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MeetingBlockersView } from "../shared/wire";
import { MeetingBlockers } from "@/components/MeetingBlockers";
import { MeetingStage } from "@/components/MeetingStage";
import type { TurnsPhase } from "@/components/TurnsCallBar";
import { loadLocale, t } from "@/lib/i18n";
import type { MeetingNow } from "@/lib/meeting-seats";
import { applySkinChoice, SKIN_IDS, type SkinId } from "@/lib/skins";
import { initialState, StoreContext, type Bot, type Message } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const stateName = params.get("state") ?? "listening";
const skin = params.get("skin") ?? "midnight";
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");
await loadLocale(params.get("lang") ?? "en");

const TEAM = [["maya", "Maya", "Product lead", "green"], ["theo", "Theo", "Engineer", "blue"], ["ravi", "Ravi", "Analyst", "orange"], ["priya", "Priya", "Designer", "purple"]] as const;
const members: Bot[] = TEAM.map(([id, name, title, color]) => ({
  id, name, title, color, threadId: `${id}-thread`, description: "", notifications: true, unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
}));
const STARTED = Date.now() - 134_000;
const ASKED = "Any blockers?";
const QUESTION = "Which layout should the pricing page use?";
const messages: Message[] = [
  { id: "asked", at: STARTED + 90_000, role: "user", kind: "text", text: ASKED },
  { id: "answer", at: STARTED + 96_000, role: "bot", kind: "text", turnTerminal: true, from: { botId: "priya", name: "Priya", color: "purple" }, text: QUESTION },
];
const blockers: MeetingBlockersView = {
  token: "preview", total: 2,
  current: { number: 2, botId: "priya", question: QUESTION, choices: ["Three columns with a comparison table", "One plan at a time", "Keep the current page"], allowsCustom: true },
  results: [{ number: 1, botId: "theo", question: "Which region should we host in?", answer: "Dublin" }],
};
const quiet: MeetingNow = { speakingId: null, askingId: null, workingId: null, queuedIds: [] };
interface Scene { phase: TurnsPhase; now: MeetingNow; level: number; heard: string; caption: string }
const LISTENING: Scene = { phase: "listening", now: { ...quiet, hasSomethingIds: ["theo"] }, level: 0.6, heard: "Maya, draft the page. Theo, check the API", caption: "" };
const SCENES: Record<string, Scene> = {
  listening: LISTENING,
  speaking: { phase: "speaking", now: { ...quiet, speakingId: "maya", queuedIds: ["theo"] }, level: 0, heard: "", caption: "I'll draft the page after the call and leave it in my chat." },
  decision: { phase: "listening", now: { ...quiet, askingId: "priya" }, level: 0, heard: "", caption: "" },
};

function Preview() {
  const [muted, setMuted] = useState(false);
  const [captions, setCaptions] = useState(true);
  const scene = SCENES[stateName] ?? LISTENING;
  const nothing = () => {};
  return (
    <MeetingStage
      {...scene} name="Launch room" callId="room" startedAt={STARTED} members={members} messages={messages}
      status={t(scene.phase === "speaking" ? "call.turns.speaking" : "call.turns.listening")} muted={muted} captions={captions} reading={scene.phase === "speaking"} needsReview={false}
      waiting={stateName === "decision"} note={null} noteFix={null}
      blockers={stateName === "decision" && <MeetingBlockers stage members={members} view={blockers} sending={false} error={false} onAnswer={nothing} onDismiss={nothing} />}
      onRetry={nothing} onMinimize={nothing} onInterrupt={nothing} onEnd={nothing}
      onMute={() => setMuted(!muted)} onCaptions={() => setCaptions(!captions)}
    />
  );
}

const value = { state: { ...initialState, bots: members, connected: true }, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreContext.Provider value={value}><div className="h-dvh bg-app"><Preview /></div></StoreContext.Provider>
  </StrictMode>,
);
