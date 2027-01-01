import { useRef, useState } from "react";
import { AppWindow, CalendarClock, Send, Share2, X } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { saveWebhookCredential, webhookCredentialStore } from "@/lib/webhook-credentials";
import type { WebhookCredential, WebhookTrigger } from "@/lib/webhooks";
import { applyAppTriggerFrame, type AppTrigger } from "@/lib/app-triggers";
import { api, type Bot } from "@/state/store";
import type { LocaleKey } from "@/locales";
import type { TriggerRecipe } from "../../../shared/trigger-recipes";
import { Select } from "../Select";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useLocalWebhookReach, WebhookReachNote } from "./WebhookReachNote";

export type SetUpKind = "schedule" | "webhook" | "app";
type RecipeAnswer =
  | { kind: "webhook"; trigger: WebhookTrigger; verification: string; credential?: WebhookCredential }
  | { kind: "app"; trigger: AppTrigger; verification: string };

/** The bot "+ New" talks to: an explicit preference (e.g. active department), else the one open now, else the most recently talked to. */
export function defaultBot(bots: readonly Bot[], selectedId: string, preferredBotId?: string): Bot | undefined {
  if (preferredBotId) {
    const preferred = bots.find((bot) => bot.id === preferredBotId);
    if (preferred) return preferred;
  }
  const open = bots.find((bot) => bot.id === selectedId);
  if (open) return open;
  const lastAt = (bot: Bot) => bot.messages.at(-1)?.at ?? 0;
  return [...bots].sort((left, right) => lastAt(right) - lastAt(left))[0];
}

/** "+ New": say what should happen and a bot sets it up in chat, exactly as if you had asked it there. */
export function NewAutomation({ initialText = "", preferredBotId, onClose, onSetUpYourself, onOpenAutomation }: {
  initialText?: string;
  /** Optional bot id to pre-select (for example, when creating a routine while filtered to a department). */
  preferredBotId?: string;
  onClose: () => void;
  /** The bot this box would have asked, so the editor starts with it chosen. */
  onSetUpYourself: (kind: SetUpKind, botId: string) => void;
  onOpenAutomation?: (id: string) => void;
}) {
  const state = useStoreSelector((s) => ({ bots: s.bots, selectedId: s.selectedId }), sameFields), dispatch = useStoreDispatch();
  const localReach = useLocalWebhookReach();
  const bots = state.bots.filter((bot) => !bot.hidden);
  const [text, setText] = useState(initialText);
  const [botId, setBotId] = useState(() => defaultBot(bots, state.selectedId, preferredBotId)?.id ?? "");
  const [yourself, setYourself] = useState(false);
  const [kind, setKind] = useState<SetUpKind>("schedule");
  const [recipesOpen, setRecipesOpen] = useState(false);
  const [recipes, setRecipes] = useState<TriggerRecipe[] | null>(null);
  const [recipe, setRecipe] = useState<TriggerRecipe | null>(null);
  const [recipeBotId, setRecipeBotId] = useState(botId);
  const [target, setTarget] = useState("");
  const [recipePrompt, setRecipePrompt] = useState("");
  const [creating, setCreating] = useState(false);
  const [recipeError, setRecipeError] = useState<string | null>(null);
  const [result, setResult] = useState<{ verification: string; kind: string; triggerId: string } | null>(null);
  // A remote client may read the recipes but not create one, and cannot open the webhook it would make.
  const recipesAllowed = window.ogb?.remoteClient?.active !== true;
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, onClose);
  const bot = bots.find((candidate) => candidate.id === botId);

  const send = () => {
    const request = text.trim();
    if (!request || !bot) return;
    // A normal chat message: the bot sets the automation up with its trigger tool and the person sees its card there.
    dispatch({ type: "select", id: bot.id });
    dispatch({ type: "send", botId: bot.id, text: request, threadId: bot.threadId });
    onClose();
  };
  const choice = (value: SetUpKind, label: string, Icon: typeof CalendarClock) => (
    <button type="button" role="radio" aria-checked={kind === value} onClick={() => setKind(value)}
      className={cn("flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left text-[14px]", kind === value ? "border-accent/70 bg-accent/10 text-ink" : "border-hairline/50 text-ink-secondary hover:bg-raised")}>
      <Icon size={16} className="shrink-0 text-accent" />{label}
    </button>
  );
  const openRecipes = async () => {
    setRecipesOpen(true);
    setRecipeError(null);
    if (recipes) return;
    try {
      const answer = await api<{ recipes: TriggerRecipe[] }>("/api/trigger-recipes");
      setRecipes(answer.recipes);
    } catch (caught) {
      setRecipeError(caught instanceof Error ? caught.message : String(caught));
    }
  };
  const chooseRecipe = (chosen: TriggerRecipe) => {
    setRecipe(chosen);
    setRecipeBotId(botId || bots[0]?.id || "");
    setTarget("");
    setRecipePrompt("");
    setRecipeError(null);
    setResult(null);
  };
  const createRecipe = async () => {
    if (!recipe) return;
    setCreating(true);
    setRecipeError(null);
    try {
      const answer = await api<RecipeAnswer>("/api/trigger-recipes", {
        method: "POST",
        body: JSON.stringify({ recipeId: recipe.id, botId: recipeBotId, target: target.trim(), prompt: recipePrompt.trim() }),
      });
      if (answer.kind === "webhook") {
        dispatch({ type: "webhookPatched", webhook: answer.trigger });
        if (answer.credential) await saveWebhookCredential(webhookCredentialStore(), answer.trigger.id, answer.credential);
      } else applyAppTriggerFrame({ kind: "app-trigger", botId: answer.trigger.botId, trigger: answer.trigger });
      setResult({ verification: answer.verification, kind: answer.kind, triggerId: answer.trigger.id });
    } catch (caught) {
      setRecipeError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-5 pt-[14vh] backdrop-blur-sm" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("automations.newBox.title")} tabIndex={-1} className="w-full max-w-[560px] rounded-2xl border border-hairline/60 bg-panel p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-[17px] font-semibold text-ink">
            {recipe ? t(recipe.titleKey as LocaleKey) : recipesOpen ? t("automations.recipes.title") : yourself ? t("automations.newBox.when") : t("automations.newBox.title")}
          </h2>
          <button type="button" onClick={onClose} aria-label={t("automations.newBox.cancel")} className="rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={16} /></button>
        </div>
        {result ? (
          <>
            <div role="status" className="mt-4 rounded-xl bg-inset px-3.5 py-3 text-[13px] leading-5 text-ink">{result.verification}</div>
            {result.kind === "webhook" && (localReach ? <WebhookReachNote className="mt-2" /> : <p className="mt-2 text-[12px] leading-5 text-ink-secondary">{t("automations.recipes.webhookNext")}</p>)}
            <p className="mt-3 text-[12px] text-ink-secondary">{t("automations.recipes.done")}</p>
            <div className="mt-5 flex justify-end gap-2">
              {onOpenAutomation && <button type="button" onClick={() => { onOpenAutomation(result.triggerId); onClose(); }} className="rounded-xl bg-control px-4 py-2 text-[13px] text-ink hover:bg-raised-hover">{t("automations.recipes.openTrigger")}</button>}
              <button type="button" onClick={onClose} className="rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110">{t("automations.recipes.close")}</button>
            </div>
          </>
        ) : recipe ? (
          <>
            <p className="mt-1 text-[13px] leading-5 text-ink-secondary">{t(recipe.summaryKey as LocaleKey)}</p>
            {recipe.kind === "webhook" && localReach ? <WebhookReachNote className="mt-2 rounded-lg bg-inset px-3 py-2" /> : <p className="mt-2 rounded-lg bg-inset px-3 py-2 text-[12px] leading-5 text-ink-secondary">
              {t(recipe.provider === "github" ? "triggerRecipe.guide.github" : "triggerRecipe.guide.slack")}
            </p>}
            <div className="mt-4 space-y-3">
              {bots.length > 1 && <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("automations.newBox.bot")}</span>
                <Select value={recipeBotId} onChange={(event) => setRecipeBotId(event.target.value)} aria-label={t("automations.newBox.bot")} className="w-full">
                  {bots.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                </Select>
              </label>}
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t(recipe.targetKey as LocaleKey)}</span>
                <input autoFocus value={target} onChange={(event) => setTarget(event.target.value)} placeholder={recipe.provider === "github" ? "owner/repository" : "#channel"} className="w-full rounded-xl border border-hairline/60 bg-inset px-3 py-2.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent/70" />
                {recipe.scope === "repository-branch" && <span className="mt-1.5 block text-[12px] leading-4 text-ink-tertiary">{t("triggerRecipe.target.branchHint")}</span>}
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-medium text-ink-secondary">{t("automations.recipes.instructions")}</span>
                <textarea value={recipePrompt} onChange={(event) => setRecipePrompt(event.target.value)} rows={3} placeholder={t("automations.recipes.instructionsPlaceholder")} className="w-full resize-y rounded-xl border border-hairline/60 bg-inset px-3 py-2.5 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-tertiary focus:border-accent/70" />
              </label>
            </div>
            {recipeError && <div role="alert" className="mt-3 text-[12px] text-danger">{recipeError}</div>}
            <div className="mt-5 flex items-center justify-between">
              <button type="button" disabled={creating} onClick={() => { setRecipe(null); setRecipeError(null); }} className="rounded-lg px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink">{t("automations.recipes.back")}</button>
              <button type="button" disabled={creating || !recipeBotId || (recipe.targetRequired && !target.trim())} onClick={() => void createRecipe()} className="rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40">
                {creating ? t("automations.recipes.creating") : t("automations.recipes.create")}
              </button>
            </div>
          </>
        ) : recipesOpen ? (
          <>
            <p className="mt-1 text-[13px] text-ink-secondary">{t("automations.recipes.choose")}</p>
            <div className="mt-4 max-h-[55vh] space-y-2 overflow-y-auto pr-1">
              {recipes === null ? !recipeError && <div className="py-6 text-center text-[13px] text-ink-secondary">{t("automations.recipes.loading")}</div>
                : recipes.map((one) => <button key={one.id} type="button" onClick={() => chooseRecipe(one)} className="block w-full rounded-xl border border-hairline/50 px-3.5 py-3 text-left hover:bg-raised">
                  <span className="block text-[13px] font-medium text-ink">{t(one.titleKey as LocaleKey)}</span>
                  <span className="mt-0.5 block text-[12px] leading-5 text-ink-secondary">{t(one.summaryKey as LocaleKey)}</span>
                </button>)}
            </div>
            {recipeError && <div role="alert" className="mt-3 text-[12px] text-danger">{recipeError}</div>}
            <div className="mt-4">
              <button type="button" onClick={() => setRecipesOpen(false)} className="rounded-lg px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink">{t("automations.recipes.back")}</button>
            </div>
          </>
        ) : yourself ? (
          <>
            <div role="radiogroup" aria-label={t("automations.newBox.when")} className="mt-4 space-y-2">
              {choice("schedule", t("automations.newBox.onSchedule"), CalendarClock)}
              {choice("app", t("automations.newBox.whenAppEvent"), AppWindow)}
              {choice("webhook", t("automations.newBox.whenApp"), Share2)}
            </div>
            <div className="mt-5 flex items-center justify-between gap-2">
              <button type="button" onClick={() => setYourself(false)} className="rounded-lg px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink">{t("automations.newBox.back")}</button>
              <button type="button" onClick={() => onSetUpYourself(kind, bot?.id ?? "")} className="rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110">{t("automations.newBox.continue")}</button>
            </div>
          </>
        ) : (
          <>
            <textarea autoFocus value={text} onChange={(event) => setText(event.target.value)} rows={3} aria-label={t("automations.newBox.title")} placeholder={t("automations.newBox.placeholder")}
              onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !imeComposing(event.nativeEvent)) { event.preventDefault(); send(); } }}
              className="mt-4 w-full resize-none rounded-xl border border-hairline/60 bg-inset px-3.5 py-3 text-[14px] leading-relaxed text-ink outline-none placeholder:text-ink-tertiary focus:border-accent/70" />
            {bots.length === 0 && <p className="mt-2 text-[13px] text-warning">{t("automations.newBox.noBots")}</p>}
            {bots.length > 1 && (
              <label className="mt-3 flex items-center gap-2 text-[13px] text-ink-secondary">
                {t("automations.newBox.bot")}
                <Select size="sm" value={botId} onChange={(event) => setBotId(event.target.value)} aria-label={t("automations.newBox.bot")} className="max-w-[220px]">
                  {bots.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                </Select>
              </label>
            )}
            <div className="mt-4 flex items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                {recipesAllowed && <button type="button" onClick={() => void openRecipes()} className="rounded-lg px-2 py-1.5 text-[13px] text-accent hover:bg-accent/10">{t("automations.recipes.open")}</button>}
                <button type="button" onClick={() => setYourself(true)} className="rounded-lg px-2 py-1.5 text-[13px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("automations.newBox.yourself")}</button>
              </div>
              <button type="button" disabled={!text.trim() || !bot} onClick={send} className="flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-40"><Send size={14} />{t("automations.newBox.send")}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
