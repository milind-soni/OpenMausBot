import { Suspense, use, useEffect, type ReactNode } from "react";
import type { SettingsPageId } from "../settings-index";
import { useSettingsShell } from "../settings-shell";
import { SettingsSkeletonCard } from "../SettingsStates";
import { OverviewPage } from "./OverviewPage";

type PageComponent = () => ReactNode;

interface LazyPage {
  /** The one component this page is drawn as, before and after its code arrives, so it never remounts on arrival. */
  Page: () => ReactNode;
  loaded: () => boolean;
  preload: () => Promise<void>;
}

function lazyPage(load: () => Promise<PageComponent>): LazyPage {
  let pending: Promise<PageComponent> | null = null;
  let resolved: PageComponent | null = null;
  const start = () => (pending ??= load().then(
    (component) => (resolved = component),
    (error: unknown) => { pending = null; throw error; },
  ));
  function Page() {
    const Resolved = resolved ?? use(start());
    return <Resolved />;
  }
  return { Page, loaded: () => resolved !== null, preload: () => start().then(() => {}) };
}

const LAZY_PAGES: Partial<Record<SettingsPageId, LazyPage>> = {
  devices: lazyPage(() => import("./DevicesPage").then((m) => m.DevicesPage)),
  ai: lazyPage(() => import("./AiPage").then((m) => m.AiPage)),
  bots: lazyPage(() => import("./BotsPage").then((m) => m.BotsPage)),
  desktops: lazyPage(() => import("./DesktopsPage").then((m) => m.DesktopsPage)),
  vault: lazyPage(() => import("./DataPages").then((m) => m.VaultPage)),
  usage: lazyPage(() => import("./SpendingPage").then((m) => m.SpendingPage)),
  transfer: lazyPage(() => import("./ImportExportPage").then((m) => m.ImportExportPage)),
  storage: lazyPage(() => import("./StoragePage").then((m) => m.StoragePage)),
  data: lazyPage(() => import("./DataPages").then((m) => m.DataPage)),
  people: lazyPage(() => import("./DataPages").then((m) => m.PeoplePage)),
  installations: lazyPage(() => import("./DataPages").then((m) => m.InstallationsPage)),
  account: lazyPage(() => import("./AccountPages").then((m) => m.AccountPage)),
  plan: lazyPage(() => import("./AccountPages").then((m) => m.PlanPage)),
  app: lazyPage(() => import("./AppPages").then((m) => m.AppPage)),
  general: lazyPage(() => import("./AppPages").then((m) => m.GeneralPage)),
  appearance: lazyPage(() => import("./AppPages").then((m) => m.AppearancePage)),
  privacy: lazyPage(() => import("./AppPages").then((m) => m.PrivacyPage)),
  features: lazyPage(() => import("./FeaturesPage").then((m) => m.FeaturesPage)),
};

export function preloadSettingsPage(page: SettingsPageId): Promise<void> {
  return LAZY_PAGES[page]?.preload() ?? Promise.resolve();
}

export function preloadSettingsPages(): Promise<void> {
  return Promise.all(Object.values(LAZY_PAGES).map((entry) => entry?.preload())).then(() => {});
}

/** Tells the window once a page it had to wait for is on screen, so a link into that page can land on its row. */
function Shown({ onShown }: { onShown: () => void }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  useEffect(() => { onShown(); }, []);
  return null;
}

/** `onShown` is called when a page whose code was still loading arrives; a page already loaded draws at once and never calls it. */
export function SettingsPageBody({ page, onShown }: { page: SettingsPageId; onShown?: () => void }) {
  const { place } = useSettingsShell();
  if (page === "overview") return <OverviewPage />;
  const entry = LAZY_PAGES[page];
  if (!entry) return null;
  const waiting = !entry.loaded();
  return (
    <Suspense fallback={<><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>}>
      <entry.Page />
      {waiting && onShown ? <Shown onShown={onShown} /> : null}
    </Suspense>
  );
}
