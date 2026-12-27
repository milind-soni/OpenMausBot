import { reviewText } from "../comparison/view";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { paintResult, resultCard, resultWords, type PreviewStatus, type ResultCard } from "@/lib/result-card";
import { landscape, palettes, scenes, type Scene } from "@/lib/result-art";
import { steelBodyImage } from "@/lib/steel-body";
import { Layer } from "../Layer";
import { Segmented, Switch } from "../SettingsPrimitives";
import { closeConversationDialog } from "./conversation-share";
import { download } from "./download";
import { TemplatePreview } from "./TemplatePreview";

const field = "mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[14px] text-ink focus-visible:ring-2 focus-visible:ring-focus";
const close = closeConversationDialog;

function ArtworkPicker({ scene, select }: { scene: Scene; select: (next: Scene) => void }) {
  const id = useId();
  return <fieldset className="min-w-0">
    <legend className="mb-2 font-medium">{t("result.style")}</legend>
    <div className="grid grid-cols-3 gap-3">
      {scenes.map((name) => {
        const palette = palettes[name];
        const gradient = id + name;
        return <label key={name} className="group relative cursor-pointer text-center">
          <input className="peer sr-only" type="radio" name={id} checked={name === scene} onChange={() => select(name)} />
          <svg viewBox="0 0 380 112" preserveAspectRatio="xMidYMid slice" aria-hidden="true"
            className="h-14 w-full rounded-xl ring-1 ring-inset ring-hairline group-hover:ring-ink-secondary peer-checked:ring-2 peer-checked:ring-ink peer-checked:ring-offset-2 peer-checked:ring-offset-panel peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-focus">
            <defs><linearGradient id={gradient} x2="0" y2="68%"><stop stopColor={palette.sky} /><stop offset="1" stopColor={palette.haze} /></linearGradient></defs>
            <rect width="380" height="112" fill={`url(#${gradient})`} />
            {landscape(name).map(({ d, fill }) => <path key={d} d={d} fill={fill} />)}
          </svg>
          {name === scene && <span className="absolute end-1.5 top-1.5 rounded-full bg-ink p-0.5 text-app"><Check size={13} strokeWidth={3} aria-hidden="true" /></span>}
          <span className="mt-1.5 block text-ink-secondary peer-checked:font-semibold peer-checked:text-ink">{t(`result.${name}`)}</span>
        </label>;
      })}
    </div>
  </fieldset>;
}

export function ResultDialog({ text }: { text: string }) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [card, setCard] = useState(() => resultCard(reviewText(text)));
  const [mode, setMode] = useState<"result" | "template">("result");
  const [scene, setScene] = useState<Scene>("alpine");
  const [mark, setMark] = useState<HTMLImageElement>();
  const [status, setStatus] = useState<PreviewStatus>("empty");
  const [feedback, setFeedback] = useState("");
  useModalDialog(panel, close);
  useEffect(() => {
    const src = steelBodyImage("cursor", 128, 1);
    if (!src) return;
    const image = new Image();
    image.onload = () => setMark(image);
    image.src = src;
    return () => { image.onload = null; };
  }, []);
  useLayoutEffect(() => {
    if (!canvas.current) return;
    try { setStatus(paintResult(canvas.current, card, mark, scene)); }
    catch { setStatus("failed"); }
  }, [card, mark, scene, mode]);
  const edit = (patch: Partial<ResultCard>) => { setCard({ ...card, ...patch }); setFeedback(""); };
  const save = () => {
    if (!canvas.current || status !== "ready") return;
    try {
      canvas.current.toBlob((blob) => {
        if (!blob) { setFeedback(t("result.failed")); return; }
        try { download(blob, "MausBot.png"); }
        catch { setFeedback(t("result.failed")); }
      }, "image/png");
    } catch { setFeedback(t("result.failed")); }
  };
  const copy = async () => {
    const outcome = await copyText(resultWords(card));
    setFeedback(t(outcome === "copied" ? "chat.copyMessageDone" : "common.copyFailed"));
  };
  return <Layer modal>
    <div className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={panel} role="dialog" tabIndex={-1} aria-labelledby={titleId} aria-modal="true"
        className="ui-modal flex max-h-full w-full max-w-[840px] flex-col text-ink shadow-2xl outline-none">
        <header className="px-5 pb-4 pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id={titleId} className="text-[20px] font-semibold tracking-[-0.01em]">{t("result.share")}</h2>
            <Segmented<"result" | "template"> label={t("resultTemplate.mode")} value={mode}
              options={[{ value: "result", label: t("resultTemplate.result") }, { value: "template", label: t("resultTemplate.tab") }]}
              onChange={(next) => { setFeedback(""); setMode(next); }} />
          </div>
          <p className="mt-2 text-[13px] text-ink-secondary">{t(mode === "template" ? "resultTemplate.private" : "result.review")}</p>
        </header>
        {mode === "template" ? <TemplatePreview /> : <>
          <div className="grid min-h-0 gap-6 overflow-y-auto px-5 pb-5 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4 text-[13px]">
              <ArtworkPicker scene={scene} select={setScene} />
              <label>{t("result.title")}<input className={field} dir="auto" value={card.title} onChange={(event) => edit({ title: event.target.value })} /></label>
              <label>{t("result.text")}<textarea className={field} rows={9} dir="auto" value={card.body} onChange={(event) => edit({ body: event.target.value })} /></label>
              <label className="flex min-h-9 cursor-pointer items-center justify-between gap-2">
                {t("result.sign")}
                <Switch aria-label={t("result.sign")} checked={card.signed} onClick={() => edit({ signed: !card.signed })} />
              </label>
            </div>
            <div className="flex min-w-0 items-center justify-center rounded-2xl bg-inset p-5 max-md:row-start-1">
              <canvas ref={canvas} hidden={status !== "ready"} role="img" aria-label={resultWords(card)} className="h-auto w-full max-w-[344px] rounded-2xl shadow-lg" />
              {status !== "ready" && <p role="status" className="text-[13px] text-ink-secondary">{t(status === "long" ? "result.long" : status === "empty" ? "result.empty" : "result.failed")}</p>}
            </div>
          </div>
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline/50 px-5 py-4">
            <span role="status" className="me-auto text-[13px] text-ink-secondary">{feedback}</span>
            <button className="ui-button ui-button-md ui-button-ghost" onClick={close}>{t("common.close")}</button>
            <button className="ui-button ui-button-md" disabled={status === "empty"} onClick={() => void copy()}><Copy size={16} aria-hidden="true" />{t("result.copy")}</button>
            <button className="ui-button ui-button-md ui-button-primary" disabled={status !== "ready"} onClick={save}><Download size={16} aria-hidden="true" />{t("result.save")}</button>
          </footer>
        </>}
      </div>
    </div>
  </Layer>;
}
