// Dev-only gallery of the upgrade prompts, served at /upgrade-prompts-preview.html; not in the packaged app.
// ?state=wait|memory|cpu|hours|credit|voice|disk|browser|upgraded|declined|cloud|upgrade&layout=desktop|phone&skin=midnight|daylight&lang=de
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUp, Bot, CalendarClock, ChevronLeft, Info, LayoutGrid, MessageSquare, Plus, Search, Settings, TriangleAlert } from "lucide-react";
import { InitialsAvatar } from "@/components/Avatar";
import { CloudOfferPopup } from "@/components/CloudOfferPopup";
import { CloudUpgradePopupView } from "@/components/CloudUpgradePopup";
import { UpgradeCardView } from "@/components/UpgradeCard";
import { upgradePopupView } from "@/lib/cloud-popup";
import { loadLocale, t } from "@/lib/i18n";
import { SKIN_IDS, type SkinId } from "@/lib/skins";
import { browserUpgradeCardView, upgradeCardView, type UpgradeCardKind } from "@/lib/upgrade-card";
import type { CloudOfferPlan, CloudPlanAllowances, CloudUsage } from "@/lib/usage-meter";
import "./styles.css";

const NOW = Date.UTC(2026, 11, 9, 12);
const sizes = (extra: Partial<CloudPlanAllowances>): CloudPlanAllowances => ({ cpus: 4, memoryMb: 2048, diskGb: 6, maxDiskGb: 30, computers: 15, computerHours: 100, voiceCharacters: 30_000, ...extra });
// The public catalog as it stood when these pictures were taken; the app reads the Admin's own, whatever it says then.
const PLANS: CloudOfferPlan[] = [
  { tier: "starter", amount: 1500, allowances: sizes({ claudeCreditUsdPerMonth: 15 }) },
  { tier: "pro", amount: 4900, allowances: sizes({ cpus: 8, memoryMb: 4096, maxDiskGb: 100, computerHours: 300, voiceCharacters: 60_000, claudeCreditUsdPerMonth: 49 }) },
  { tier: "max", amount: 9900, allowances: sizes({ cpus: 8, memoryMb: 8192, maxDiskGb: 200, computerHours: 800, voiceCharacters: 180_000 }) },
];
const USAGE: CloudUsage = { tier: "starter", resetsAt: Date.UTC(2027, 0, 1), meters: [{ kind: "computerHours", used: 100, max: 100, usedUp: true }, { kind: "storage", used: 27.9, max: 30 }, { kind: "voice", used: 28_600, max: 30_000 }],
  upgrades: [{ tier: "pro", amount: 4900 }, { tier: "max", amount: 9900 }] };
const KINDS: readonly string[] = ["wait", "memory", "cpu", "hours", "credit", "voice", "disk"];
const noop = () => {};
const IDLE = { busy: null, note: null, onUpgrade: noop };

function Card({ state }: { state: string }) {
  if (state === "upgraded") return <UpgradeCardView view={null} upgraded upgrade={{ ...IDLE, note: { tone: "good", text: t("usageMeter.done", { plan: "Pro" }) } }} onDismiss={noop} onDone={noop} />;
  const kind = (KINDS.includes(state) ? state : "memory") as UpgradeCardKind;
  const view = upgradeCardView({ on: true, ownCloud: true, usage: USAGE, plans: PLANS, moment: { kind, key: "preview" }, record: undefined, now: NOW });
  if (state === "browser") return <UpgradeCardView view={browserUpgradeCardView({ on: true, plan: "starter", moment: { kind: "memory", key: "preview" }, record: undefined, trial: false, url: "#", now: NOW })} upgraded={false} upgrade={IDLE} onDismiss={noop} onDone={noop} />;
  const note = state === "declined" ? { tone: "bad" as const, text: t("usageMeter.err.paymentFailed"), fix: "plan" as const, openPlan: noop } : null;
  return <UpgradeCardView view={view} upgraded={false} upgrade={{ ...IDLE, note }} onDismiss={noop} onDone={noop} />;
}

const LAST_ROW: Record<string, [typeof Info, string]> = {
  wait: [Info, "server.memory.wait"], memory: [TriangleAlert, "chat.notice.memoryReclaimedTask"], declined: [TriangleAlert, "chat.notice.memoryReclaimedTask"],
  cpu: [TriangleAlert, "chat.notice.cloudBusyStart"], hours: [TriangleAlert, "place.view.ccNoHours.line"], browser: [TriangleAlert, "chat.notice.memoryReclaimedTask"], credit: [Info, "upgradeCard.cause.credit"],
};

function Chat({ state, phone }: { state: string; phone: boolean }) {
  const row = LAST_ROW[state];
  const RowIcon = row?.[0];
  const words = row ? t(row[1] as Parameters<typeof t>[0], { running: "Research", ahead: "0", bot: "Chief", plan: "Starter", hours: "100", month: "January" }) : null;
  return <main className="relative flex min-w-0 flex-1 flex-col bg-app">
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline/40 px-4 text-[14px] font-semibold">
      {phone && <ChevronLeft size={18} className="text-ink-secondary" aria-hidden="true" />}Chief
    </header>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-5 pt-5">
      <div className="max-w-[70%] self-end rounded-2xl bg-raised px-3.5 py-2 text-[14px] leading-5">Compare last month's numbers across all three reports</div>
      {state !== "disk" && state !== "upgraded" && <div className="h-3.5 w-[46%] rounded-md bg-card" />}
      {state === "disk" || state === "upgraded" ? <><div className="h-3.5 w-[58%] rounded-md bg-card" /><div className="h-3.5 w-[40%] rounded-md bg-card" /></> : null}
      {RowIcon && words && <p className="flex max-w-[92%] items-start gap-2 text-[13px] leading-5 text-ink-secondary"><RowIcon size={14} className="mt-[3px] shrink-0" aria-hidden="true" />{words}</p>}
    </div>
    <div className="shrink-0 pb-3">
      {state !== "none" && <Card state={state} />}
      <div className="mx-5 flex h-12 items-center justify-between rounded-2xl border border-hairline bg-card pe-2 ps-4 text-[14px] text-ink-secondary">
        Message Chief<span className="flex size-8 items-center justify-center rounded-full bg-raised text-ink-secondary"><ArrowUp size={16} aria-hidden="true" /></span>
      </div>
    </div>
  </main>;
}

function row(Icon: typeof Bot, label: string, active = false) {
  return <div key={label} className={`flex min-h-9 items-center gap-3 rounded-xl px-3 py-1.5 text-[14px] font-medium ${active ? "bg-raised text-ink" : "text-ink"}`}><Icon size={18} className="text-ink-secondary" />{label}</div>;
}

function Sidebar() {
  return <aside className="flex w-[260px] shrink-0 flex-col border-e border-hairline/40 bg-panel">
    <div className="flex gap-[7px] px-3.5 pb-1.5 pt-3.5">{[0, 1, 2].map(dot => <i key={dot} className="block size-[11px] rounded-full bg-raised" />)}</div>
    <div className="mx-3 my-2 flex items-center gap-2 rounded-xl bg-card px-3 py-2 text-[13px] text-ink-secondary"><Search size={15} />Search</div>
    <div className="px-3">{row(MessageSquare, "Chief", true)}{row(Bot, "Research")}{row(Bot, "Inbox")}{row(Plus, "New bot")}</div>
    <div className="flex-1" />
    <div className="px-3 pb-3 pt-2">
      {row(CalendarClock, "Routines")}{row(LayoutGrid, "Apps")}{row(Settings, "Settings")}
      <div className="flex min-h-[46px] items-center gap-3 rounded-xl px-3 py-2"><InitialsAvatar initials="MS" size={28} /><span className="truncate text-[14px] font-medium">Maya Shah</span></div>
    </div>
  </aside>;
}

function Popup({ state }: { state: string }) {
  if (state === "cloud") return <CloudOfferPopup view={{ price: t("cloudOffer.price", { price: "$15" }), credit: false }} onBuy={noop} onDismiss={noop} onNever={noop} />;
  const view = upgradePopupView(USAGE, PLANS, null);
  return view ? <CloudUpgradePopupView view={view} upgrade={IDLE} done={false} onDismiss={noop} onNever={noop} /> : null;
}

function Preview() {
  const params = new URLSearchParams(location.search);
  const skin = (SKIN_IDS as readonly string[]).includes(params.get("skin") ?? "") ? params.get("skin") as SkinId : "midnight";
  document.documentElement.dataset.skin = skin;
  const state = params.get("state") ?? "memory", phone = params.get("layout") === "phone" || (params.get("layout") !== "desktop" && window.innerWidth < 768);
  const popup = state === "cloud" || state === "upgrade";
  return <div className="flex h-screen overflow-hidden bg-app text-ink">
    {/* A picture is taken of the popup at rest, not partway through its entrance. */}
    <style>{".animate-pop-in, .ui-scrim { animation: none !important; }"}</style>
    {!phone && <Sidebar />}
    <Chat state={popup ? "none" : state} phone={phone} />
    {popup && <Popup state={state} />}
  </div>;
}

await loadLocale(new URLSearchParams(location.search).get("lang") ?? "en");
createRoot(document.getElementById("root")!).render(<StrictMode><Preview /></StrictMode>);
