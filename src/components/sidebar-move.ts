import { flushSync } from "react-dom";
import { reducedMotion } from "@/lib/onboarding";

const ROW = "[data-sidebar-bot-row]";

/** Names each bot's first row for the transition. A view-transition-name used twice makes the browser skip the
 * transition, so a bot drawn twice (a pinned circle and its row) is named once, and ids that read the same once
 * sanitised get their own suffix. `names` keeps a bot's name the same before and after the change. */
function nameRows(names: Map<string, string>) {
  const taken = new Set<string>();
  for (const row of document.querySelectorAll<HTMLElement>(ROW)) {
    const id = row.dataset.sidebarBotRow ?? "";
    let name = names.get(id);
    if (!name) {
      const base = `sidebar-bot-${id.replace(/[^\w-]/g, "-")}`;
      const used = new Set(names.values());
      name = base;
      for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
      names.set(id, name);
    }
    const first = !taken.has(name);
    taken.add(name);
    row.style.viewTransitionName = first ? name : "";
    row.style.setProperty("view-transition-class", first ? "sidebar-bot" : "");
  }
}

function clearRows() {
  for (const row of document.querySelectorAll<HTMLElement>(ROW)) {
    row.style.viewTransitionName = "";
    row.style.removeProperty("view-transition-class");
  }
}

let latestRun = 0;

/** A bot moving between the tiles and the list glides to its new place, and the bots around it close the gap. */
export function withSidebarMove(update: () => void): void {
  if (reducedMotion() || typeof document.startViewTransition !== "function") {
    update();
    return;
  }
  const run = ++latestRun;
  const names = new Map<string, string>();
  nameRows(names);
  const transition = document.startViewTransition(() => {
    flushSync(update);
    nameRows(names);
  });
  // A transition the browser skips (a newer one started, or the page hid) rejects `ready`; the update still runs.
  transition.ready.catch(() => {});
  void transition.finished.catch(() => {}).finally(() => { if (run === latestRun) clearRows(); });
}
