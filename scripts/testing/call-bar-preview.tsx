// The Take turns call bar in the real chat, for screenshots: a local store, a stand-in speech helper and a speaker that
// shows its caption without playing audio. ?skin=<id>&state=listening|speaking|card
import { useReducer, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatView } from "../../src/components/ChatView";
import { DesktopCapabilitiesProvider } from "../../src/components/DesktopCapabilities";
import { setAnalyticsEnabled } from "../../src/lib/analytics";
import { startCall } from "../../src/lib/call";
import { initialDesktopCapabilities } from "../../src/lib/desktop";
import { setLocale } from "../../src/lib/i18n";
import { applySkin, type SkinId } from "../../src/lib/skins";
import { speaker } from "../../src/lib/tts";
import { BotEditorStore, initialState, reducer, type AppState, type Bot, type Message } from "../../src/state/store";
import "../../src/styles.css";

setLocale("en");
setAnalyticsEnabled(false);
const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "listening";
applySkin((params.get("skin") ?? "midnight") as SkinId);

type Line = { text?: string; partial?: boolean };
const heard = new Set<(line: Line) => void>();
window.ogb = {
  platform: "darwin",
  getCapabilities: async () => initialDesktopCapabilities(),
  speechStart: async () => {},
  speechStop: async () => {},
  speechFinish: async () => {},
  onSpeechTranscript: (cb: (line: Line) => void) => { heard.add(cb); return () => heard.delete(cb); },
  onSpeechEnd: () => () => {},
} as unknown as typeof window.ogb;
const silentSpeaker = speaker as unknown as { set(next: object): void; speak(text: string): Promise<void> };
silentSpeaker.speak = (text) => {
  silentSpeaker.set({ status: "speaking", botId: "ada", caption: text });
  return new Promise(() => {});
};

const at = Date.now() - 60_000;
const said = (id: string, parentId: string | null, role: "user" | "bot", text: string): Message => ({ id, parentId, role, kind: "text", text, at });
const messages: Message[] = [
  said("m1", null, "user", "What's on my calendar today?"),
  said("m2", "m1", "bot", "You have standup at 10, lunch with Priya at 12:30 and the dentist at 3."),
  said("m3", "m2", "user", "Can you move the dentist to Friday?"),
];
const question = {
  id: "m4", parentId: "m3", role: "bot", kind: "options", at,
  card: { title: "Ada has a question", subtitle: "Dr. Lee has Friday at 9:30 or 2:00. Which one?", options: ["9:30", "2:00"], requestId: "q1", requestType: "question" },
} as unknown as Message;
const reply = said("m5", "m3", "bot", "Done. The dentist is now Friday at 2:00, and I put it on your calendar.");
const ada = {
  id: "ada", threadId: "thread-ada", name: "Ada", title: "", description: "", color: "green",
  notifications: true, unread: false, messages, voice: "voice-1", modelSelection: { instanceId: "claude", model: "m" },
} as Bot;
const config = { tts: { configured: true, ready: true, voice: "voice-1", provider: "system" } } as AppState["config"];

function Fixture() {
  const [store, dispatch] = useReducer(reducer, { ...initialState, config, bots: [ada], selectedId: "ada" });
  const [shown, setShown] = useState(messages);
  const value = { state: store, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const bot = { ...ada, messages: shown };
  Object.assign(window, { callBar: {
    hear: (text: string) => { for (const cb of heard) cb({ text, partial: true }); },
    add: (message: Message) => setShown((now) => [...now, message]),
    question, reply,
  } });
  return <BotEditorStore value={value}><main className="flex h-screen flex-col bg-app text-ink"><div className="min-h-0 flex-1"><ChatView bot={bot} /></div></main></BotEditorStore>;
}

startCall("ada");
createRoot(document.getElementById("root")!).render(<DesktopCapabilitiesProvider><Fixture /></DesktopCapabilitiesProvider>);
document.documentElement.dataset.callBarState = state;
