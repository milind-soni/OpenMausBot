import { Star } from "lucide-react";
import { favoriteKey, toggleFavoriteModel, useFavoriteModels } from "@/lib/favorite-models";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

/** The arrow away from the start of the line moves from its row to this star and back (model-menu-keys.ts); the star
 * shows while either has keyboard focus. */
export function FavoriteStar({ instanceId, model, name }: { instanceId: string; model: string; name: string }) {
  const favorite = useFavoriteModels().has(favoriteKey(instanceId, model));
  return (
    <button
      type="button"
      data-model-favorite
      tabIndex={-1}
      data-favorite-key={favoriteKey(instanceId, model)}
      aria-pressed={favorite}
      aria-label={t(favorite ? "model.favorite.remove" : "model.favorite.add", { name })}
      title={t(favorite ? "model.favorite.remove" : "model.favorite.add", { name })}
      onClick={(event) => {
        const root = event.currentTarget.closest<HTMLElement>("[data-model-picker-content]") ?? event.currentTarget.parentElement;
        const mark = favoriteKey(instanceId, model);
        toggleFavoriteModel(instanceId, model);
        queueMicrotask(() => {
          [...(root?.querySelectorAll<HTMLButtonElement>("[data-model-favorite]") ?? [])]
            .find((star) => star.dataset.favoriteKey === mark)
            ?.focus({ preventScroll: true });
        });
      }}
      className={cn("absolute end-1.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-tertiary hover:text-ink",
        favorite ? "opacity-100" : "opacity-0 group-hover/model:opacity-100 touch:opacity-100 focus-visible:opacity-100 peer-focus-visible/row:opacity-100")}
    >
      <Star size={13} aria-hidden="true" className={cn(favorite && "fill-current")} />
    </button>
  );
}
