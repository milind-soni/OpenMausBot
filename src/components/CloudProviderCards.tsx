import { Check, ExternalLink } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useMcpServers } from "@/lib/mcp-servers";
import { boatAccount, simularAccount, type ProviderAccount } from "@/lib/cloud-providers";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { SIMULAR_BOX_LIVE_URL } from "../../shared/simular-box";
import type { CloudBackend } from "../../shared/wire";
import { BoatMark } from "./BoatMark";
import { SimularBoxMark } from "./SimularBoxMark";

const PROVIDER_MARK_SIZE = 32;

function AccountLine({ account }: { account: ProviderAccount }) {
  if (account === "signed-in") {
    return (
      <span className="flex items-center gap-1 text-[11px] leading-4 text-ink-secondary" data-provider-account={account}>
        <Check size={12} className="text-success" aria-hidden="true" />
        {t("computer.cloudFrom.signedIn")}
      </span>
    );
  }
  return (
    <span className="text-[11px] font-medium leading-4 text-accent-text" data-provider-account={account}>
      {t(account === "sign-in" ? "computer.cloudFrom.signIn" : "computer.cloudFrom.connect")}
    </span>
  );
}

function ProviderCard({ backend, selected, name, caption, mark, account, onSelect }: {
  backend: CloudBackend;
  selected: boolean;
  name: string;
  caption: string;
  mark: ReactNode;
  account: ProviderAccount;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-cloud-provider={backend}
      onClick={onSelect}
      className={cn(
        "flex min-w-0 flex-col items-center gap-1 rounded-lg border px-2 pb-2.5 pt-2 text-center transition-colors hover:border-accent/40 hover:bg-control/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-card",
        selected ? "border-accent/60 bg-accent/10 text-ink" : "border-hairline/50 bg-panel/30 text-ink-secondary",
      )}
    >
      <span className="flex h-11 items-center justify-center" aria-hidden="true">{mark}</span>
      <span className="w-full truncate text-[12px] font-medium leading-4 text-ink">{name}</span>
      <span className="w-full text-[11px] leading-4 text-ink-secondary">{caption}</span>
      <AccountLine account={account} />
    </button>
  );
}

/** "Cloud desktop from": Boat, the default, or the person's own Simular Box account. A bot on a self-hosted VPS picks neither. */
export function CloudProviderCards({ value, onChange }: { value: CloudBackend; onChange: (backend: CloudBackend) => void }) {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const { servers } = useMcpServers();
  if (state.config?.cloudHome) return null;
  const simular = simularAccount(servers);
  return (
    <div className="mt-3" data-testid="cloud-from">
      <div className="text-[12px] font-medium text-ink">{t("computer.cloudFrom.title")}</div>
      <div role="group" aria-label={t("computer.cloudFrom.title")} className="mt-2 grid grid-cols-2 gap-2">
        <ProviderCard
          backend="box"
          selected={value === "box"}
          name={t("botAccess.cloud.boat")}
          caption={t("computer.cloudFrom.boatCaption")}
          mark={<BoatMark size={PROVIDER_MARK_SIZE} className="text-ink" />}
          account={boatAccount(state.config)}
          onSelect={() => onChange("box")}
        />
        <ProviderCard
          backend="simular"
          selected={value === "simular"}
          name={t("botAccess.cloud.simular")}
          caption={t("computer.cloudFrom.simularCaption")}
          mark={<SimularBoxMark size={PROVIDER_MARK_SIZE} />}
          account={simular}
          onSelect={() => onChange("simular")}
        />
      </div>
      {value === "simular" && simular === "signed-in" && (
        <a
          href={SIMULAR_BOX_LIVE_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="simular-live-view"
          className="mt-2 inline-flex items-center gap-1 text-[12px] font-medium text-accent-text hover:underline"
        >
          {t("computer.cloudFrom.openLiveView")}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

/** The Cloud desktop tile's glyph, with the chosen provider's mark at its corner. */
export function CloudTileIcon({ backend, selected, Icon }: { backend: CloudBackend; selected: boolean; Icon: (props: { size?: number; className?: string }) => ReactNode }) {
  return (
    <span className="relative flex" data-cloud-tile-provider={backend}>
      <Icon size={16} className={cn("shrink-0", selected ? "text-accent" : "text-ink-secondary")} />
      {backend !== "vps" && (
        <span className="absolute -bottom-1 -right-1.5 flex rounded-[3px] bg-card p-px">
          {backend === "simular" ? <SimularBoxMark size={8} /> : <BoatMark size={8} className="text-ink" />}
        </span>
      )}
    </span>
  );
}
