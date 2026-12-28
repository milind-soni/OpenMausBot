import { useSyncExternalStore } from "react";
import { t, tFromServer } from "@/lib/i18n";
import { SKINS, THEME_SKINS, applySkinChoice, readSkinChoice, subscribeSkin, type SkinChoice } from "@/lib/skins";
import { Segmented, SettingRow } from "./SettingsPrimitives";

const THEMES = [
  { choice: "system", label: "settings.theme.system" },
  { choice: THEME_SKINS.light, label: "settings.theme.light" },
  { choice: THEME_SKINS.dark, label: "settings.theme.dark" },
] as const satisfies readonly { choice: SkinChoice; label: string }[];

/** A skin's name as shown, or the id itself for one this window does not know. Most skin names are proper names and
 * stay as they are; one in plain words (Classic Daylight) is translated. */
export function skinName(id: string): string {
  const skin = SKINS.find((each) => each.id === id);
  return skin ? tFromServer(`skins.name.${skin.id}`, skin.name) : id;
}

export function useSkinChoice(): SkinChoice {
  return useSyncExternalStore(subscribeSkin, readSkinChoice, readSkinChoice);
}

export function ThemeRow({ simple = false }: { simple?: boolean }) {
  const choice = useSkinChoice();
  const look = THEMES.some((theme) => theme.choice === choice) || !SKINS.some((skin) => skin.id === choice) ? undefined : skinName(choice);
  return (
    <SettingRow
      title={t(simple ? "settings.theme.lightOrDark" : "settings.theme.title")}
      subtitle={look ? t("settings.theme.look", { name: look }) : simple ? undefined : t("settings.theme.subtitle")}
    >
      <Segmented value={choice} onChange={applySkinChoice}
        label={t(simple ? "settings.theme.lightOrDark" : "settings.theme.title")}
        options={THEMES.map((theme) => ({ value: theme.choice, label: t(simple && theme.choice === "system" ? "settings.simple.theme.system" : theme.label) }))} />
    </SettingRow>
  );
}
