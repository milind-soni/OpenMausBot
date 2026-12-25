import { track } from "./analytics";
import type { CloudSource } from "./cloud-plan";

function impression(source: CloudSource) {
  return (element: HTMLElement | null) => {
    if (!element || typeof IntersectionObserver === "undefined") return;
    let active = true;
    const stop = () => { active = false; observer.disconnect(); };
    const observer = new IntersectionObserver(entries => {
      if (!active || !entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.5)) return;
      stop();
      track("cloud_entry_shown", { source });
    }, { threshold: 0.5 });
    observer.observe(element);
    return stop;
  };
}

export const cloudEntry = {
  settings: impression("app_settings"),
  routines: impression("app_routines"),
  missedRuns: impression("app_missed_runs"),
  pages: impression("app_pages"),
  onboarding: impression("app_onboarding"),
  card: impression("app_card"),
  howTo: impression("app_howto"),
  popup: impression("cloud_popup"),
  update: impression("update_popup"),
  pro: impression("app_whats_new_pro"),
  team: impression("app_whats_new_team"),
};
