import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";

import { t } from "@/lib/i18n";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const INPUT_CLASS = "w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none disabled:opacity-50";
const GEMINI_KEY_URL = "https://aistudio.google.com/apikey";
const PROVIDER_LABEL = { openai: "OpenAI", xai: "Grok (xAI)", gemini: "Gemini", openrouter: "OpenRouter", modelgo: "ModelGo", higgsfield: "Higgsfield", chatgpt: "ChatGPT sign-in", custom: "Custom" } as const;

export function AvatarImageGenerator({
  botLabel,
  disabled,
  generating,
  onGenerate,
}: {
  botLabel: string;
  disabled: boolean;
  generating: boolean;
  onGenerate: (direction: string) => Promise<void>;
}) {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const imageGen = state.config?.imageGen;
  const [direction, setDirection] = useState("");
  const busy = disabled || generating;
  const ready = imageGen?.ready ?? imageGen?.configured === true;
  const primary = imageGen?.primary ?? (imageGen?.provider ? { provider: imageGen.provider, configured: imageGen.configured } : null);
  const inUse = primary?.configured ? primary.provider : imageGen?.fallback?.configured ? imageGen.fallback.provider : null;
  const usable = ready ? inUse : null;

  return (
    <div className="mt-5 border-t border-hairline/40 pt-4">
      <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
        <Sparkles size={14} className="text-accent" /> {t("botIdentity.ai.generateWith")}
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">
        {usable ? t("botIdentity.ai.usingProvider", { provider: PROVIDER_LABEL[usable] }) : t("botIdentity.ai.noProvider")}{" "}
        <button
          type="button"
          onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "imageGeneration" })}
          className="cursor-pointer text-accent hover:underline"
        >
          {t("botIdentity.ai.openImageSettings")}
        </button>
      </p>
      {!usable && (
        <p className="mt-1 text-[11px] leading-relaxed text-ink-secondary">
          {t("botIdentity.ai.providerNeeded")}{" "}
          <a href={GEMINI_KEY_URL} target="_blank" rel="noreferrer" className="text-accent-text hover:underline focus-visible:underline">
            {t("botIdentity.ai.getGeminiKey")}
          </a>
        </p>
      )}

      <textarea
        value={direction}
        disabled={busy || !ready}
        onChange={(event) => setDirection(event.target.value.slice(0, 400))}
        maxLength={400}
        placeholder={t("botIdentity.ai.directionPlaceholder", { name: botLabel })}
        aria-label={t("botIdentity.ai.directionLabel")}
        className={`${INPUT_CLASS} mt-3 min-h-[72px] resize-none`}
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <span className="text-[11px] tabular-nums text-ink-secondary">{direction.length}/400</span>
        <button
          type="button"
          onClick={() => {
            if (!busy && ready) void onGenerate(direction.trim());
          }}
          disabled={busy || !ready}
          className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
        >
          {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
          {generating ? t("botIdentity.ai.generating") : t("botIdentity.ai.generate")}
        </button>
      </div>
    </div>
  );
}
