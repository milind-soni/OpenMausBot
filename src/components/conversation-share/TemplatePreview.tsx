import { useState } from "react";
import { Copy, Download } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { stayCalculator, templatePrompt, templates, type Template } from "@/lib/result-template";
import { Segmented } from "../SettingsPrimitives";
import { closeConversationDialog } from "./conversation-share";
import { download } from "./download";

export function TemplatePreview() {
  const [kind, setKind] = useState<Template>("stays");
  const [feedback, setFeedback] = useState("");
  const prompt = templatePrompt(kind);
  const calculator = kind === "stays" ? stayCalculator() : "";
  const copy = async () => {
    const outcome = await copyText(prompt);
    setFeedback(t(outcome === "copied" ? "chat.copyMessageDone" : "common.copyFailed"));
  };
  const save = () => {
    setFeedback("");
    try { download(new Blob([calculator], { type: "text/html;charset=utf-8" }), "MausBot-stays.html"); }
    catch { setFeedback(t("resultTemplate.failed")); }
  };
  return <>
    <div className="min-h-0 space-y-3 overflow-y-auto px-5 pb-4 text-[13px] leading-[18px]">
      <Segmented<Template> label={t("resultTemplate.pick")} value={kind} options={[...templates()]}
        onChange={(next) => { setFeedback(""); setKind(next); }} />
      {calculator && <div className="space-y-2">
        <h3 className="font-medium">{t("resultTemplate.file")}</h3>
        <p className="text-ink-secondary">{t("resultTemplate.description")} {t("resultTemplate.preview")}</p>
        <iframe title={t("resultTemplate.title")} sandbox="allow-scripts" referrerPolicy="no-referrer"
          className="block h-[min(52vh,500px)] w-full rounded-xl border border-hairline" srcDoc={calculator} />
      </div>}
      <div className="space-y-2">
        <h3 className="font-medium">{t("resultTemplate.prompt")}</h3>
        <p dir="auto" className="select-text whitespace-pre-wrap rounded-xl bg-inset p-3">{prompt}</p>
      </div>
    </div>
    <footer className="flex flex-wrap items-center justify-end gap-2 px-5 pb-4">
      <span role="status" className="me-auto text-[13px] text-ink-secondary">{feedback}</span>
      <button className="ui-button ui-button-md ui-button-ghost" onClick={closeConversationDialog}>{t("common.close")}</button>
      <button className={calculator ? "ui-button ui-button-md" : "ui-button ui-button-md ui-button-primary"} onClick={() => void copy()}>
        <Copy size={16} aria-hidden="true" />{t("resultTemplate.copy")}
      </button>
      {calculator && <button className="ui-button ui-button-md ui-button-primary" onClick={save}>
        <Download size={16} aria-hidden="true" />{t("resultTemplate.save")}
      </button>}
    </footer>
  </>;
}
