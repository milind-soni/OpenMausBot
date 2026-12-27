import { useState } from "react";
import { Paperclip } from "lucide-react";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { DIRECT_PATH } from "@/state/direct-chats";
import type { DirectMessage } from "../../../shared/direct-messages";

export function DirectFile({ peer, message }: { peer: string; message: DirectMessage }) {
  const [status, setStatus] = useState<"idle" | "busy" | "failed">("idle");
  const file = message.attachment;
  if (!file) return null;
  async function download() {
    if (!file || status === "busy") return;
    setStatus("busy");
    try {
      const body = await api<{ name: string; base64: string }>(DIRECT_PATH + "?peer=" + encodeURIComponent(peer) + "&file=" + message.id);
      if (body.name !== file.name) throw new Error("File changed");
      const bytes = Uint8Array.from(atob(body.base64), c => c.charCodeAt(0));
      if (bytes.length !== file.bytes) throw new Error("Incomplete file");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      setStatus("idle");
    } catch { setStatus("failed"); }
  }
  return <button data-direct-file="" type="button" disabled={status === "busy"} onClick={() => void download()}
    className="flex max-w-full items-center gap-1.5 rounded-md py-1 text-[14px] text-ink-secondary hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
    <Paperclip size={15} aria-hidden="true" />
    <span className="truncate">{status === "busy" ? t("direct.loading") : file.name}</span>
    {status === "failed" && <span className="shrink-0"> · {t("common.tryAgain")}</span>}
  </button>;
}
