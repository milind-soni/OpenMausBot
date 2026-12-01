import type { ActionView } from "../../../shared/skill-burger/computer";
import { t } from "@/lib/i18n";

/** Where an action lands, in the person's language. */
function target(view: ActionView): string {
  const on = view.on;
  if (!on) return view.app ?? "";
  if ("label" in on) return on.app ? t("skillBurger.computer.inApp", { label: on.label, app: on.app }) : t("skillBurger.computer.element", { label: on.label });
  return "window" in on ? t("skillBurger.computer.inWindow", { window: on.window }) : t("skillBurger.computer.onScreen");
}

const SCROLL = { up: "skillBurger.computer.scrollUp", down: "skillBurger.computer.scrollDown", left: "skillBurger.computer.scrollLeft", right: "skillBurger.computer.scrollRight" } as const;

/** One recorded action as a line: "Click “Save” in TextEdit", "Type {recipient}", "Press ⌘S". */
export function actionText(view: ActionView): string {
  const input = view.input === "text" ? t("skillBurger.computer.savedText") : `{${view.input ?? ""}}`;
  const app = view.app ?? "";
  switch (view.kind) {
    case "click": return t("skillBurger.computer.click", { target: target(view) });
    case "doubleClick": return t("skillBurger.computer.doubleClick", { target: target(view) });
    case "rightClick": return t("skillBurger.computer.rightClick", { target: target(view) });
    case "type": return t("skillBurger.computer.type", { input });
    case "fill": return t("skillBurger.computer.fill", { target: target(view), input });
    case "press": return t("skillBurger.computer.press", { keys: view.keys ?? "" });
    case "scroll": return t(SCROLL[(view.direction ?? "down") as keyof typeof SCROLL] ?? SCROLL.down, { target: target(view) });
    case "drag": return t("skillBurger.computer.drag", { target: target(view) });
    case "menu": return t("skillBurger.computer.menu", { menu: view.menu ?? "", app });
    case "open": return t("skillBurger.computer.open", { app });
    case "front": return t("skillBurger.computer.front", { app });
  }
}

/** A computer step's line: its first action, and how many more follow. */
export function computerText(first: ActionView, total: number): string {
  const line = actionText(first);
  return total > 1 ? t("skillBurger.computer.more", { line, count: total - 1 }) : line;
}
