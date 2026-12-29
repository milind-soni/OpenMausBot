import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { optimisticMessageId } from "@/state/optimistic-send";
import type { Message } from "@/state/store";

function PendingSend({ at }: { at: number }) {
  const [waiting, setWaiting] = useState(() => Date.now() >= at + 10_000);
  useEffect(() => {
    if (waiting) return;
    const timer = setTimeout(() => setWaiting(true), Math.max(0, at + 10_000 - Date.now()));
    return () => clearTimeout(timer);
  }, [at, waiting]);
  return waiting ? <span role="status" className="self-end text-[12px] text-ink-secondary">{t("direct.sending")}</span> : null;
}

export function SendStatus({ message }: { message: Pick<Message, "id" | "sendId" | "at"> }) {
  if (!message.sendId || message.id !== optimisticMessageId(message.sendId)) return null;
  return <PendingSend key={message.id} at={message.at} />;
}
