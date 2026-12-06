// Dev-only picture of the model button of a My Cloud bot opened in place, served at /placed-model-preview.html; not in
// the packaged app. The real button over a fake store, with a stand-in for what this computer's server hands back as My
// Cloud's models. Beside it, one of this computer's own bots, to compare the two buttons.
// ?mode=simple|advanced &skin=midnight|daylight &place=ready|asleep &open=0|1 &busy=1
import { StrictMode, useReducer } from "react";
import { createRoot } from "react-dom/client";
import { ModelPicker } from "@/components/ModelPicker";
import { PlacedModelPill } from "@/components/PlacedBotMenu";
import { BotAvatar } from "@/components/Avatar";
import { loadLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { applySkinChoice } from "@/lib/skins";
import { initialState, reducer, StoreContext, type AppState, type Bot, type InstanceInfo } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const advanced = params.get("mode") === "advanced";
setAdvancedMode(advanced);
applySkinChoice(params.get("skin") === "daylight" ? "daylight" : "midnight");
await loadLocale(params.get("lang") ?? "en");

type Option = InstanceInfo["models"]["options"][number];
const engine = (instanceId: string, driverKind: string, displayName: string, options: Option[]): InstanceInfo => ({
  instanceId, driverKind, displayName, access: "subscription", snapshot: { state: "available", authenticated: true },
  models: { default: options[0]!.id, options }, capabilities: { effortLevels: ["low", "medium", "high"] },
});
const CLOUD = [
  engine("claude", "claudeAgent", "Claude", [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }, { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }]),
  engine("codex", "codex", "ChatGPT", [{ id: "gpt-5.5", label: "GPT-5.5" }, { id: "gpt-5.5-mini", label: "GPT-5.5 mini" }]),
];
const HERE = [engine("claude", "claudeAgent", "Claude", [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }, { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }])];
const bot = (id: string, name: string, model: string): Bot => ({
  id, name, title: "", description: "", notifications: false, unread: false, color: id.startsWith("cloud:") ? "purple" : "blue", messages: [],
  threadId: `${id}-main`, mainThreadId: `${id}-main`, busy: params.get("busy") === "1", modelSelection: { instanceId: "claude", model },
  tasks: [{ threadId: `${id}-main`, title: "Flats", createdAt: 1 }],
}) as Bot;
const BOTS = [bot("cloud:atlas", "Atlas", "claude-opus-5-5"), bot("scout", "Scout", "claude-sonnet-5-5")];

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = new URL(url, location.href).pathname;
  if (!path.startsWith("/api/")) return realFetch(input, init);
  if (path === "/api/places/cloud/models") return params.get("place") === "asleep" ? Response.json({ error: "My Cloud is asleep.", code: "place_asleep" }, { status: 503 }) : Response.json({ instances: CLOUD });
  if (path === "/api/limits") return Response.json({ engines: [{ engine: "claude", usedPercent: 82, blocked: false, resetsAt: Date.now() + 3_600_000, windows: [] }] });
  return Response.json({ error: "not in the preview" }, { status: 404 });
};

function Row({ shown }: { shown: Bot }) {
  const pill = shown.id.startsWith("cloud:") ? <PlacedModelPill bot={shown} quiet={advanced} /> : <ModelPicker bot={shown} threadId={shown.threadId} quiet={advanced} />;
  return <div data-row={shown.id} className="flex w-[560px] flex-col rounded-2xl border border-hairline/50 bg-canvas">
    <div className="flex h-[50px] items-center gap-2 px-4">
      <BotAvatar bot={shown} size={24} /><span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{shown.name}</span>
      {!advanced && pill}
    </div>
    {advanced && <div className="m-3 mt-0 flex flex-col gap-2 rounded-2xl border border-hairline/50 bg-composer p-3">
      <span className="text-[14px] text-ink-tertiary">Message {shown.name}</span>
      <div className="flex items-center gap-1">{pill}</div>
    </div>}
  </div>;
}

function Gallery() {
  const [state, dispatch] = useReducer(reducer, null, (): AppState => ({ ...initialState, bots: BOTS, instances: HERE, selectedId: BOTS[0]!.id, connected: true, hydrated: true }));
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return <StoreContext.Provider value={value as never}>
    <div className="flex min-h-dvh w-full flex-col items-start gap-4 bg-app p-6 text-ink">{state.bots.map((entry) => <Row key={entry.id} shown={entry} />)}</div>
  </StoreContext.Provider>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);

window.setTimeout(() => {
  if (params.get("open") === "1") document.querySelector<HTMLElement>("[data-placed-model]")?.click();
  if (params.get("open") === "here") document.querySelector<HTMLElement>('[data-tour="model"]')?.click();
  window.setTimeout(() => { document.documentElement.dataset.ready = "1"; }, 500);
}, 900);
