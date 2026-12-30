import { useEffect, useId, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { phonePairNowAction } from "@/lib/phone-pairing";
import { api } from "@/state/store";
import { threadLinkServer, threadRefUrl } from "@/lib/thread-refs";
import { useStoreDispatch } from "@/state/store-select";
import { TemplateModal } from "../TemplateCard";
import { closeConversationDialog, type ConversationTarget } from "./conversation-share";

export function PhoneHandoff({ target }: { target: ConversationTarget }) {
  const id = useId();
  const dispatch = useStoreDispatch();
  const [note, setNote] = useState("");
  const [server, setServer] = useState<string | null>();
  useEffect(() => {
    const request = new AbortController();
    void api<{ publicUrl?: string }>("/api/settings/custom-domain", { signal: request.signal, background: true, timeoutMs: 4000 })
      .then(({ publicUrl }) => setServer(publicUrl ? threadLinkServer(publicUrl) : null))
      .catch(() => { if (!request.signal.aborted) setServer(null); });
    return () => request.abort();
  }, []);
  const link = threadRefUrl(target, server);
  const pair = () => {
    closeConversationDialog();
    dispatch(phonePairNowAction());
  };
  const copy = async () => setNote(t(await copyText(link) === "copied" ? "chat.copyMessageDone" : "common.copyFailed"));
  return <TemplateModal title={t("result.phone")} labelledBy={id} onClose={closeConversationDialog}
    footer={<>
      <button type="button" className="ui-button ui-button-md" onClick={pair}>{t("sidebar.menu.connectPhone")}</button>
      <button type="button" className="ui-button ui-button-md" disabled={server === undefined} onClick={() => void copy()}>{t("task.copyLink")}</button>
      <button type="button" className="ui-button ui-button-md ui-button-primary" onClick={closeConversationDialog}>{t("common.close")}</button>
    </>}>
    <p className="text-[13px] text-ink-secondary">{t("result.scan")}</p>
    {server === undefined ? <p role="status">{t("home.loading")}</p> : <QRCodeSVG value={link} title={t("result.phone")} size={216} level="M" marginSize={4} className="mx-auto mt-4 h-auto max-w-full rounded-xl" />}
    <p className="mt-2 text-center text-[13px] text-ink-secondary" role="status">{note}</p>
  </TemplateModal>;
}
