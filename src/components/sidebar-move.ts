import { flushSync } from "react-dom";
import { reducedMotion } from "@/lib/onboarding";

const ROW = "[data-sidebar-bot-row]";

function nameRows(named: boolean) {
  for (const row of document.querySelectorAll<HTMLElement>(ROW)) {
    row.style.viewTransitionName = named ? `sidebar-bot-${(row.dataset.sidebarBotRow ?? "").replace(/[^\w-]/g, "-")}` : "";
    row.style.setProperty("view-transition-class", named ? "sidebar-bot" : "");
  }
}

/** A bot moving between the tiles and the list glides to its new place, and the bots around it close the gap. */
export function withSidebarMove(update: () => void): void {
  if (reducedMotion() || typeof document.startViewTransition !== "function") {
    update();
    return;
  }
  nameRows(true);
  const transition = document.startViewTransition(() => {
    flushSync(update);
    nameRows(true);
  });
  void transition.finished.finally(() => nameRows(false));
}
