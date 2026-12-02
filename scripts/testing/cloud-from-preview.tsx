// The Screen panel's "Where <bot> works" picker with its "Cloud desktop from" row, for screenshots. Every request the
// panel makes is answered here, so nothing reaches a server, Boat or Simular. `?provider=simular&box=connected` picks
// Simular Box and signs its card in; `skin` picks the skin.
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ComputerPanel } from "../../src/components/ComputerPanel";
import { BotEditorStore, initialState, type Bot, type ConfigStatus, type InstanceInfo } from "../../src/state/store";
import { setAdvancedMode } from "../../src/lib/interface-mode";
import { applySkin, type SkinId } from "../../src/lib/skins";
import { setAnalyticsEnabled } from "../../src/lib/analytics";
import { setLocale } from "../../src/lib/i18n";
import type { CloudBackend } from "../../shared/wire";
import "../../src/styles.css";

const params = new URLSearchParams(location.search);
setAnalyticsEnabled(false);
setLocale(params.get("lang") ?? "en");
setAdvancedMode(false);
applySkin((params.get("skin") ?? "daylight") as SkinId);

const boxConnected = params.get("box") === "connected";
const servers = boxConnected
  ? [{ name: "simular-box", enabled: true, type: "http", url: "https://mcp.box.simular.ai/mcp", auth: "signed-in" }]
  : [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
window.fetch = async (input) => {
  const path = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).split("?")[0];
  if (path === "/api/mcp/servers") return json({ servers });
  if (/^\/api\/bots\/[\w-]+\/computer$/.test(path)) return json({ surface: "cloud", configured: true, box: null });
  if (path.endsWith("/computer/screenshot")) return json({ error: "no computer yet" }, 404);
  return json({});
};

const instance = {
  instanceId: "claude", displayName: "Claude", driverKind: "claude", enabled: true,
  capabilities: { computerMcp: true, browserMcp: true, localComputerMcp: true },
  models: { options: [{ id: "claude-sonnet", label: "Claude Sonnet" }] }, snapshot: { state: "available" },
} as unknown as InstanceInfo;
const config = {
  box: { configured: params.get("boat") !== "none", keySaved: true },
  features: { browser: true },
} as unknown as ConfigStatus;
const baseBot = {
  id: "quill", name: "Quill", threadId: "quill-thread", messages: [], tasks: [{ threadId: "quill-thread", title: "Plan", createdAt: 1, busy: false }],
  modelSelection: { instanceId: "claude", model: "claude-sonnet" }, computer: "cloud", browser: true, busy: false,
} as unknown as Bot;

function Fixture() {
  const [backend, setBackend] = useState<CloudBackend>(params.get("provider") === "simular" ? "simular" : "box");
  const bot = useMemo(() => ({ ...baseBot, cloudBackend: backend }), [backend]);
  const value = useMemo(() => ({
    state: { ...initialState, bots: [bot], selectedId: bot.id, instances: [instance], config, computerOpen: true },
    dispatch: (action: { type: string; patch?: Partial<Bot> }) => {
      if (action.type === "updateBot" && action.patch?.cloudBackend) setBackend(action.patch.cloudBackend);
    },
    flushBotPatches: async () => bot,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  }), [bot]);
  return (
    <BotEditorStore value={value as never}>
      <div className="flex h-screen justify-end bg-app text-ink">
        <ComputerPanel bot={bot} />
      </div>
    </BotEditorStore>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
