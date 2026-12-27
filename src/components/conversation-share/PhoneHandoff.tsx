import { useId, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { phonePairNowAction } from "@/lib/phone-pairing";
import { threadRefUrl } from "@/lib/thread-refs";
import { useStoreDispatch } from "@/state/store-select";
import { TemplateModal } from "../TemplateCard";
import { closeConversationDialog, type ConversationTarget } from "./conversation-share";

export function PhoneHandoff({ target }: { target: ConversationTarget }) {
  const id = useId();
  const dispatch = useStoreDispatch();
  const [note, setNote] = useState("");
  const link = threadRefUrl(target);
  const pair = () => {
    closeConversationDialog();
    dispatch(phonePairNowAction());
  };
  const copy = async () => setNote(t(await copyText(link) === "copied" ? "chat.copyMessageDone" : "common.copyFailed"));
  return <TemplateModal title={t("result.phone")} labelledBy={id} onClose={closeConversationDialog}
    footer={<>
      <button type="button" className="ui-button ui-button-md" onClick={pair}>{t("sidebar.menu.connectPhone")}</button>
      <button type="button" className="ui-button ui-button-md" onClick={() => void copy()}>{t("task.copyLink")}</button>
      <button type="button" className="ui-button ui-button-md ui-button-primary" onClick={closeConversationDialog}>{t("common.close")}</button>
    </>}>
    <p className="text-[13px] text-ink-secondary">{t("result.scan")}</p>
    <QRCodeSVG value={link} title={t("result.phone")} size={216} level="M" marginSize={4} className="mx-auto mt-4 h-auto max-w-full rounded-xl" />
    <p className="mt-2 text-center text-[13px] text-ink-secondary" role="status">{note}</p>
  </TemplateModal>;
}
