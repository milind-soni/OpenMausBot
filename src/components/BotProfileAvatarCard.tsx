import { ImagePlus, Loader2, Trash2 } from "lucide-react";

import type { Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import {
  PICKABLE_STATES,
  MAUS_COLOR_LABEL,
  colorSwatch,
  MAUS_COLOR_NAMES,
  type MausMotion,
  type MausState,
} from "@/lib/mascot";
import { BOT_AVATAR_CROPS } from "../../shared/bot-avatar";
import { EVERYDAY_BODY_IDS, FESTIVAL_IDS, FESTIVALS, type BotBodyId } from "../../shared/bot-body";
import { BotAvatar, MausAvatar } from "./Avatar";
import { WinkfoldBodyPicker } from "./WinkfoldBodyPicker";
import { isWinkfoldBody } from "../../shared/winkfold-bodies";
import { useFestivalDress, wornBody } from "@/lib/festival-dress";
import { AvatarImageGenerator } from "./AvatarImageGenerator";
import { AvatarFraming, OrganizationAvatarIcons, RESET_MASCOT_PATCH, useAvatarImage, type AvatarPatch } from "./avatar-editing";
import { t } from "@/lib/i18n";
import { bodyName, colorName, expressionName, faceName, festivalName } from "@/lib/mascot-names";
import { MascotBodyColorSwatch } from "./MascotBodyColorSwatch";
import { MascotFaceColorPicker } from "./MascotFaceColorPicker";
import { MascotMaterialPicker } from "./MascotMaterialPicker";

export function BotProfileAvatarCard({
  bot,
  activeState,
  mascotMotion,
  onPatch,
}: {
  bot: Bot;
  activeState: MausState;
  mascotMotion: { kind: Exclude<MausMotion, "none">; nonce: number } | null;
  onPatch: (patch: AvatarPatch) => void;
}) {
  const { fileRef, crop, uploading, generating, busy, error, upload, removeImage, generate } = useAvatarImage(bot, onPatch);
  // What the bot shows: a festival costume in place of its own body while it is dressed up.
  const shownBody = wornBody(bot.mascotBody, bot.color, useFestivalDress()) ?? "cursor";

  return (
    <div className="overflow-hidden rounded-xl border border-hairline/40 bg-card">
      <div className="flex items-center justify-between border-b border-hairline/40 px-3 py-2.5">
        <span className="rounded-lg bg-control px-3 py-1.5 text-[14px] font-medium text-ink">{t("botIdentity.avatar")}</span>
        <button
          disabled={busy}
          onClick={() => onPatch(RESET_MASCOT_PATCH)}
          className="rounded-md px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"
        >
          {t("botIdentity.resetMascot")}
        </button>
      </div>

      <div className="p-3">
        <OrganizationAvatarIcons busy={busy} onUpload={(file) => void upload(file)} />
        {crop !== "mascot" && bot.avatarUrl ? (
          <AvatarFraming bot={bot} disabled={busy} onPatch={onPatch} />
        ) : (
          <div className="flex justify-center py-3">
            <BotAvatar
              bot={bot}
              state={activeState}
              size={112}
              motion={mascotMotion?.kind ?? "none"}
              motionKey={mascotMotion?.nonce ?? 0}
            />
          </div>
        )}

        <div className="mt-2 flex gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            onChange={(event) => void upload(event.target.files?.[0])}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
          >
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <ImagePlus size={14} />}
            {t("botIdentity.uploadImage")}
          </button>
          {bot.avatarUrl && (
            <button
              type="button"
              onClick={removeImage}
              disabled={busy}
              aria-label={t("botIdentity.removeAvatar")}
              title={t("botIdentity.removeImage")}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
        <div className="mt-1.5 text-[12px] text-ink-secondary">{t("botIdentity.imageTypes")}</div>

        {/* Circle, Rounded and Square only crop a custom photo. Keep the row for a bot already on one, so it can switch back. */}
        {(bot.avatarUrl || crop !== "mascot") && (
          <>
            <div className="mb-2 mt-4 text-[12px] font-medium text-ink-secondary">
              {t("botIdentity.shape")}
            </div>
            <div className="grid grid-cols-4 overflow-hidden rounded-lg border border-hairline/40">
              {BOT_AVATAR_CROPS.map((candidate, index) => (
                <button
                  key={candidate}
                  type="button"
                  disabled={busy}
                  aria-pressed={crop === candidate}
                  onClick={() => onPatch({ avatarCrop: candidate })}
                  className={cn(
                    "py-1.5 text-[13px] disabled:opacity-50",
                    index > 0 && "border-l border-hairline/40",
                    crop === candidate ? "bg-control text-ink" : "text-ink-secondary hover:bg-control/60 hover:text-ink",
                  )}
                >
                  {t(`botIdentity.crop.${candidate}` as never)}
                </button>
              ))}
            </div>
          </>
        )}

        {crop === "mascot" && (
          <>
            <MascotFaceColorPicker bot={bot} disabled={busy} onPatch={onPatch} />
            <MascotMaterialPicker bot={bot} disabled={busy} onPatch={onPatch} />
            {/* A Winkfold drawing has no expressions of its own. */}
            {!isWinkfoldBody(shownBody) && (
              <>
                <div className="mb-2 mt-4 text-[12px] font-medium text-ink-secondary">
                  {t("botIdentity.expression")}
                </div>
                <div className="grid grid-cols-5 gap-2">
                  {PICKABLE_STATES.map((expression) => (
                    <button
                      key={expression}
                      type="button"
                      disabled={busy}
                      aria-pressed={activeState === expression}
                      onClick={() => onPatch({ mascotExpression: expression })}
                      className={cn(
                        "group relative flex h-[58px] items-center justify-center rounded-xl bg-inset transition-colors hover:bg-control disabled:opacity-50",
                        activeState === expression && "ring-2 ring-accent-border",
                      )}
                      aria-label={t("mascot.useExpression", { expression: expressionName(expression) })}
                    >
                      <MausAvatar color={bot.color} faceColor={bot.mascotFaceColor} material={bot.mascotMaterial} bodyColor={bot.mascotBodyColor} bodyId={shownBody} state={expression} size={42} animated={false} />
                      <span
                        aria-hidden="true"
                        data-expression-label=""
                        className="pointer-events-none absolute -top-7 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-md border border-hairline/50 bg-menu px-2 py-0.5 text-[12px] text-ink opacity-0 shadow-lg transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                      >{faceName(expression)}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        <div className="mb-2 mt-4 text-[12px] font-medium text-ink-secondary">
          {t("botIdentity.color")}
        </div>
        <div className="flex flex-wrap gap-2.5">
          {MAUS_COLOR_NAMES.map((color) => (
            <button
              key={color}
              type="button"
              disabled={busy}
              aria-pressed={!bot.mascotBodyColor && bot.color === color}
              onClick={() => onPatch({ color, ...(bot.mascotBodyColor ? { mascotBodyColor: null } : {}) })}
              className={cn(
                "size-10 rounded-full border-2 border-transparent transition-transform hover:scale-110 disabled:opacity-50",
                !bot.mascotBodyColor && bot.color === color && "ring-2 ring-accent-border ring-offset-2 ring-offset-card",
              )}
              style={{ background: colorSwatch(color) }}
              title={t(MAUS_COLOR_LABEL[color])}
              aria-label={t("mascot.useColor", { color: colorName(color) })}
            />
          ))}
          <MascotBodyColorSwatch
            bot={bot}
            disabled={busy}
            onPatch={onPatch}
            className="size-10 transition-transform hover:scale-110"
            selectedClassName="ring-2 ring-accent-border ring-offset-2 ring-offset-card"
            holeClassName="bg-card"
          />
        </div>

        {crop === "mascot" && (
          <>
            <div className="mb-2 mt-4 text-[12px] font-medium text-ink-secondary">
              {t("botIdentity.body")}
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {EVERYDAY_BODY_IDS.map((id) => (
                <BodyButton key={id} id={id} name={bodyName(id)} bot={bot} busy={busy} onPatch={onPatch} />
              ))}
            </div>
            {FESTIVAL_IDS.map((festival) => (
              <div key={festival}>
                <div className="mb-2 mt-4 text-[12px] font-medium text-ink-secondary">
                  {festivalName(festival)}
                </div>
                <div className="grid grid-cols-5 gap-1.5" data-festival-bodies={festival}>
                  {FESTIVALS[festival].bodies.map((id) => (
                    <BodyButton key={id} id={id} name={bodyName(id)} bot={bot} busy={busy} onPatch={onPatch} />
                  ))}
                </div>
              </div>
            ))}
            <WinkfoldBodyPicker
              body={bot.mascotBody ?? "cursor"}
              headingClassName="mb-2 mt-4 text-[12px] font-medium text-ink-secondary"
              renderBody={(id) => <BodyButton key={id} id={id} name={bodyName(id)} bot={bot} busy={busy} onPatch={onPatch} />}
            />
          </>
        )}

        <AvatarImageGenerator
          botLabel={bot.title || bot.name}
          disabled={uploading}
          generating={generating}
          onGenerate={generate}
        />

        {error && <div role="alert" className="mt-3 text-[12px] text-danger">{error}</div>}
      </div>
    </div>
  );
}

function BodyButton({ id, name, bot, busy, onPatch }: {
  id: BotBodyId;
  name: string;
  bot: Bot;
  busy: boolean;
  onPatch: (patch: AvatarPatch) => void;
}) {
  const selected = (bot.mascotBody ?? "cursor") === id;
  return (
    <button
      type="button"
      disabled={busy}
      aria-pressed={selected}
      aria-label={t("mascot.useBody", { name })}
      onClick={() => onPatch({ mascotBody: id })}
      className={cn(
        "flex items-center justify-center rounded-lg py-1.5 disabled:opacity-50",
        selected ? "bg-control text-ink" : "text-ink-secondary hover:bg-control/60",
      )}
    >
      <MausAvatar color={bot.color} faceColor={bot.mascotFaceColor} material={bot.mascotMaterial} bodyColor={bot.mascotBodyColor} bodyId={id} size={34} animated={false} trackPointer={false} />
    </button>
  );
}
