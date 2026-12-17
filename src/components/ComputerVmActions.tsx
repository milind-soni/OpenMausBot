import { Loader2, Power } from "lucide-react";
import { t } from "@/lib/i18n";

export function ComputerVmActions({ mode, botName, busy, pending, onAction }: {
  mode: string;
  botName: string;
  busy: boolean;
  pending: string | null;
  onAction: (action: "vm-restart" | "vm-delete") => void;
}) {
  return (
    <>
      <button
        onClick={() => onAction("vm-restart")}
        disabled={pending !== null || busy}
        className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-accent/30 bg-accent/10 py-2 text-[13px] text-ink hover:bg-accent/15 disabled:opacity-50"
        title={busy ? t("computer.restartVmBlocked") : t("computer.restartVmTitle", { name: botName })}
      >
        {pending === "vm-restart" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
        {pending === "vm-restart" ? t("computer.restartingVm") : t("computer.restartVm")}
      </button>
      {mode === "per-bot" && (
        <button
          onClick={() => onAction("vm-delete")}
          disabled={pending !== null || busy}
          className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-danger/30 py-2 text-[13px] text-danger hover:bg-danger/10 disabled:opacity-50"
          title={busy ? t("computer.deleteVmBlocked") : t("computer.deleteVmTitle", { name: botName })}
        >
          {pending === "vm-delete" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
          {t("computer.deleteVm")}
        </button>
      )}
    </>
  );
}
