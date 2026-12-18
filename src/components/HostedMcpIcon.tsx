import { Blocks, Clapperboard, CreditCard, Mail, PhoneCall, RadioTower, Smartphone, type LucideIcon } from "lucide-react";

import type { HostedGlyph, HostedMcpApp } from "../../shared/hosted-mcp-apps";

const LOGOS = import.meta.glob<string>("../assets/*/logo.png", { eager: true, import: "default" });
const GLYPHS = {
  blocks: Blocks,
  clapperboard: Clapperboard,
  "credit-card": CreditCard,
  mail: Mail,
  "phone-call": PhoneCall,
  "radio-tower": RadioTower,
  smartphone: Smartphone,
} as const satisfies Record<HostedGlyph, LucideIcon>;

/** The app's 40 px tile: its logo, or its glyph on a neutral tile. */
export function HostedMcpIcon({ app }: { app: HostedMcpApp }) {
  if ("logo" in app.icon) return <img src={LOGOS[`../assets/${app.icon.logo}/logo.png`]} alt="" className="size-10 shrink-0 rounded-xl object-contain" />;
  const Glyph = GLYPHS[app.icon.glyph];
  return <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-raised text-ink-secondary"><Glyph size={19} aria-hidden="true" /></span>;
}
