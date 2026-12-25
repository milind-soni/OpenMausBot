import type { EffortLevel } from "../../shared/wire";
import { t } from "./i18n";

export function effortLabel(level: EffortLevel): string {
  return t(`model.effort.${level}` as Parameters<typeof t>[0]);
}
