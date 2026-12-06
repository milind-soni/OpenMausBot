import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Lock, X } from "lucide-react";
import departmentsDark from "@/assets/whats-new/team-departments-dark.webp";
import departmentsLight from "@/assets/whats-new/team-departments-light.webp";
import officeDark from "@/assets/whats-new/team-office-network-dark.webp";
import officeLight from "@/assets/whats-new/team-office-network-light.webp";
import ownAppsDark from "@/assets/whats-new/team-own-apps-dark.webp";
import ownAppsLight from "@/assets/whats-new/team-own-apps-light.webp";
import { cn } from "@/lib/cn";
import { useColorScheme } from "@/lib/color-scheme";
import { t } from "@/lib/i18n";
import type { TeamNewsSlide } from "@/lib/team-news";
import type { LocaleKey } from "@/locales";
import { CLOSE, PRIMARY, SHEET } from "../cloud-buy/parts";
import { ClaudeMark } from "../ProviderIcons";

export const TEAM_NEWS_POPUP = "[data-team-news]";

const WORDS: Record<TeamNewsSlide, { title: LocaleKey; body: LocaleKey; picture: LocaleKey }> = {
  ownApps: { title: "teamNews.ownApps.title", body: "teamNews.ownApps.body", picture: "teamNews.ownApps.picture" },
  ownClaude: { title: "teamNews.ownClaude.title", body: "teamNews.ownClaude.body", picture: "teamNews.ownClaude.picture" },
  departments: { title: "teamNews.departments.title", body: "teamNews.departments.body", picture: "teamNews.departments.picture" },
  officeNetwork: { title: "teamNews.officeNetwork.title", body: "teamNews.officeNetwork.body", picture: "teamNews.officeNetwork.picture" },
};
const SHOTS: Partial<Record<TeamNewsSlide, { light: string; dark: string }>> = {
  ownApps: { light: ownAppsLight, dark: ownAppsDark },
  departments: { light: departmentsLight, dark: departmentsDark },
  officeNetwork: { light: officeLight, dark: officeDark },
};
const FRAME = "relative aspect-[2/1] shrink-0 overflow-hidden bg-ink/[0.035] [@media(max-height:600px)]:hidden";
const NAV = "ui-button ui-button-pill min-h-9 gap-1 px-3";
const titleId = (slide: TeamNewsSlide) => `team-news-${slide}-title`;

/** A slide's picture: the app's own screen, in the look the person uses; the Claude sign-in is drawn, so it reads the same
 * in every language and never shows anyone's address. */
function Picture({ slide }: { slide: TeamNewsSlide }) {
  const scheme = useColorScheme(), shot = SHOTS[slide];
  if (shot) return <div data-team-news-picture={slide} className={FRAME}>
    <img src={scheme === "dark" ? shot.dark : shot.light} alt={t(WORDS[slide].picture)} decoding="async" draggable={false} className="absolute inset-0 size-full select-none object-cover" />
  </div>;
  return <div data-team-news-picture={slide} role="img" aria-label={t(WORDS[slide].picture)} className={cn(FRAME, "grid place-items-center")}>
    <div className="flex w-[74%] min-w-[260px] items-center gap-3 rounded-xl border-[0.5px] border-ink/10 bg-app p-3 shadow-sm">
      <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[#d97757]/12"><ClaudeMark size={22} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium text-ink">Claude</div>
        <div className="flex items-center gap-1 whitespace-nowrap text-[12px] text-ink-secondary"><Lock size={12} aria-hidden="true" />{t("teamNews.ownClaude.private")}</div>
      </div>
      <span className="shrink-0 rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success">{t("teamNews.ownClaude.signedIn")}</span>
    </div>
  </div>;
}

/**
 * New in Team mode: one slide at a time, with Next, Back, its dots and the arrow keys. Got it on the last slide, ×, Escape
 * and a click outside end it, and it is seen once whichever way it ends.
 */
export function TeamNewsPopup({ slides, onDone }: { slides: readonly TeamNewsSlide[]; onDone: () => void }) {
  const [at, setAt] = useState(0);
  const slide = slides[at] ?? slides[0]!, count = slides.length, last = at === count - 1;
  const go = (to: number) => { if (to >= 0 && to < count) setAt(to); };
  useEffect(() => { document.getElementById(titleId(slide))?.focus(); }, [slide]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); return; }
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const forward = (event.key === "ArrowRight") !== (document.dir === "rtl");
      event.preventDefault();
      go(at + (forward ? 1 : -1));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const words = WORDS[slide];
  return <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6" onMouseDown={event => { if (event.target === event.currentTarget) onDone(); }}>
    <div role="dialog" aria-modal="true" aria-labelledby={titleId(slide)} data-team-news={slide} tabIndex={-1}
      className={cn(SHEET, "animate-pop-in relative flex max-h-full w-full max-w-[520px] flex-col overflow-hidden outline-none")}>
      <div className="min-h-0 overflow-y-auto">
        <Picture slide={slide} />
        <div className="flex flex-col px-6 pt-5">
          <p className="text-[12px] font-medium uppercase leading-4 tracking-[0.06em] text-ink-tertiary">{t("teamNews.eyebrow")}</p>
          <h2 id={titleId(slide)} tabIndex={-1} className="mt-1 text-[19px] font-semibold leading-6 tracking-[-0.012em] text-ink outline-none! [text-wrap:balance]">{t(words.title)}</h2>
          <p className="mt-2 text-[14px] leading-5 text-ink-secondary [text-wrap:pretty]">{t(words.body)}</p>
        </div>
      </div>
      <div className="mt-5 flex items-center gap-3 border-t-[0.5px] border-ink/10 px-4 py-2.5">
        <div className="flex flex-1 items-center gap-1.5">
          {count > 1 && slides.map((of, index) => <button key={of} type="button" aria-label={t("whatsNew.slideOf", { n: index + 1, count })} aria-current={index === at ? "true" : undefined}
            onClick={() => go(index)} className="grid size-6 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-focus">
            <span aria-hidden="true" className={cn("block h-1.5 rounded-full transition-all duration-300 motion-reduce:transition-none", index === at ? "w-4 bg-ink" : "w-1.5 bg-ink/25")} />
          </button>)}
        </div>
        {at > 0 && <button type="button" className={NAV} onClick={() => go(at - 1)}><ArrowLeft size={14} aria-hidden="true" className="rtl:-scale-x-100" />{t("whatsNew.back")}</button>}
        {last
          ? <button type="button" data-team-news-done className={cn(PRIMARY, "min-h-9 px-4")} onClick={onDone}>{t("teamNews.done")}</button>
          : <button type="button" className={NAV} onClick={() => go(at + 1)}>{t("whatsNew.next")}<ArrowRight size={14} aria-hidden="true" className="rtl:-scale-x-100" /></button>}
      </div>
      <button type="button" onClick={onDone} aria-label={t("cloudAdd.close")} className={cn(CLOSE, "absolute end-3 top-3 z-10 bg-app/80 backdrop-blur-sm")}><X size={16} /></button>
    </div>
  </div>;
}
