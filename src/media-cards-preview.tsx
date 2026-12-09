// Dev-only gallery of the cards a bot's image and clip tools draw in the chat, served at /media-cards-preview.html; not
// in the packaged app. It mounts the real chat over a fixed store. Nothing serves the files here: a picture is asked of
// /api/attachments/preview-<w>x<h>.png and a clip of the message file route, so a screenshot script answers those.
// ?view=making|done|shapes|clip-making|clip-done|failed|strip&skin=midnight|daylight&mode=simple|advanced
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { MediaCard, MediaCardFile } from "../shared/media-card";
import { ChatView } from "@/components/ChatView";
import { setAdvancedMode } from "@/lib/interface-mode";
import { applySkinChoice, SKIN_IDS, type SkinId } from "@/lib/skins";
import { initialState, StoreContext, type AppState, type Bot, type Message } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "done";
const skin = params.get("skin") ?? "midnight";
setAdvancedMode(params.get("mode") === "advanced");
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");

const THREAD = "pepper-main";
const NOW = Date.now();
const HARBOUR = "A quiet harbour at sunrise, seen from a hill above the town: low orange sun over still water, fishing boats at anchor, soft mist between the masts, painted in loose gouache with visible brush marks";
const FERRY = "The morning ferry leaves the harbour: slow push in from the quay, gulls lifting off the rail, warm low light, the wake spreading across still water, ambient harbour sound";

let rows = 0;
const row = (secondsAgo: number, fields: Partial<Message>): Message =>
  ({ id: `m${rows += 1}`, parentId: rows > 1 ? `m${rows - 1}` : null, at: NOW - secondsAgo * 1000, role: "bot", kind: "text", text: "", ...fields }) as Message;
const ask = (text: string) => row(600, { role: "user", text });
const picture = (width: number, height: number) => ({ kind: "image" as const, path: `/store/preview-${width}x${height}.png`, mime: "image/png" });
const card = (media: MediaCard, file?: MediaCardFile, secondsAgo = 12) => row(secondsAgo, { media, ...(file ? { attachments: [file] } : {}) });
const picked = (width: number, height: number) => [madeImage(width > height ? "16:9" : width < height ? "9:16" : "1:1", width, height), picture(width, height)] as const;

const image = (aspect: string): MediaCard => ({ tool: "generate_image", prompt: HARBOUR, aspect, status: "making" });
const madeImage = (aspect: string, width: number, height: number): MediaCard =>
  ({ tool: "generate_image", prompt: HARBOUR, aspect, status: "done", model: "gpt-image-2", width, height });
const clip: MediaCard = { tool: "generate_video", prompt: FERRY, aspect: "16:9", seconds: 8, status: "making" };
const frame = (n: number, state: Partial<MediaCard> = { status: "done", model: "gpt-image-2", width: 1536, height: 1024, attachments: [picture(1536, 1024)] } as Partial<MediaCard>): MediaCard =>
  ({ tool: "generate_image", prompt: `Storyboard frame ${n}: the harbour, shot ${n}`, aspect: "16:9", savedAs: `storyboard/frame-${n}.png`, status: "making", ...state }) as MediaCard;

const VIEWS: Record<string, { busy: boolean; messages: () => Message[] }> = {
  making: { busy: true, messages: () => [ask("Paint me a harbour at sunrise."), card(image("16:9"))] },
  done: { busy: false, messages: () => [
    ask("Paint me a harbour at sunrise."), card(...picked(1536, 1024)),
    row(5, { text: "I made the harbour at sunrise, in loose gouache. Tell me if you want it warmer, or with more boats." }),
  ] },
  shapes: { busy: false, messages: () => [ask("The same, square and tall."), card(...picked(1024, 1024)), card(...picked(1024, 1536))] },
  "clip-making": { busy: true, messages: () => [ask("Make it a short clip of the morning ferry."), card(clip, undefined, 84)] },
  "clip-done": { busy: false, messages: () => [
    ask("Make it a short clip of the morning ferry."),
    card({ ...clip, status: "done", model: "google/veo-4-fast", seconds: 8, resolution: "720p", usd: 0.4 }, { kind: "file", path: "/store/ferry.webm", mime: "video/webm", name: "ferry.webm" }),
    row(5, { text: "Here is the ferry leaving at sunrise. It is 8 seconds, with harbour sound." }),
  ] },
  failed: { busy: false, messages: () => [
    ask("Paint the mayor drowning in the harbour."),
    card({ ...image("16:9"), status: "failed", reason: "OpenAI turned the request down: it may not follow its content policy." }),
    row(5, { text: "The image provider turned that one down. Want me to try a different wording?" }),
    ask("Then a clip of the ferry."),
    card({ ...clip, status: "failed", reason: "OpenRouter had not finished the clip after 14 minutes. A job was started, so it may still be charged." }),
    card(image("16:9")),
  ] },
  strip: { busy: true, messages: () => [
    ask("Storyboard the ferry film in six frames, then make the first take."),
    card(frame(1)), card(frame(2)), card(frame(3)),
    card(frame(4, { status: "failed", reason: "OpenAI image generation failed (HTTP 500, model gpt-image-2)" })),
    card(frame(5, {})),
    card({ tool: "generate_video", prompt: FERRY, aspect: "16:9", seconds: 8, savedAs: "takes/ferry-1.mp4", status: "done", model: "google/veo-4-fast", resolution: "720p", usd: 0.4 }),
  ] },
};

const shown = VIEWS[view] ?? VIEWS.done!;
const bot: Bot = {
  title: "", description: "", notifications: true, unread: false, modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
  id: "pepper", name: "Pepper", color: "orange", threadId: THREAD, mainThreadId: THREAD, busy: shown.busy, activity: shown.busy ? "working" : "idle",
  tasks: [{ threadId: THREAD, title: "Harbour", createdAt: NOW - 700_000, busy: shown.busy }], messages: shown.messages(),
} as Bot;

function Gallery() {
  const state: AppState = { ...initialState, bots: [bot], selectedId: bot.id, connected: true };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return (
    <StoreContext.Provider value={value}>
      <div className="flex h-dvh w-full overflow-hidden bg-app text-ink"><div className="flex min-w-0 flex-1 flex-col" data-preview={view}><ChatView bot={bot} /></div></div>
    </StoreContext.Provider>
  );
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (!url.pathname.startsWith("/api/")) return realFetch(input, init);
  const file = /^\/api\/threads\/([^/]+)\/messages\/([^/]+)\/file$/.exec(url.pathname);
  if (file) {
    return new Response(JSON.stringify({ url: `/api/threads/${file[1]}/messages/${file[2]}/file?media=preview`, mime: "video/webm" }),
      { status: 200, headers: { "content-type": "application/json", "x-openmausbot-media": "1" } });
  }
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);
