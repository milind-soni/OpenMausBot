import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import type { SettingsPageId } from "../settings-index";
import { useSettingsShell } from "../settings-shell";
import { SettingsSkeletonCard } from "../SettingsStates";
import { OverviewPage } from "./OverviewPage";

type PageComponent = () => ReactNode;

interface LazyPage {
  Component: ComponentType;
  resolved: PageComponent | null;
  preload: () => Promise<void>;
}

function lazyPage(load: () => Promise<PageComponent>): LazyPage {
  let pending: Promise<{ default: PageComponent }> | null = null;
  const start = () => (pending ??= load().then((component) => {
    entry.resolved = component;
    return { default: component };
  }));
  const entry: LazyPage = {
    resolved: null,
    preload: () => start().then(() => {}),
    Component: lazy(start),
  };
  return entry;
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

export function SettingsPageBody({ page }: { page: SettingsPageId }) {
  const { place } = useSettingsShell();
  if (page === "overview") return <OverviewPage />;
  const entry = LAZY_PAGES[page];
  if (!entry) return null;
  if (entry.resolved) {
    const Resolved = entry.resolved;
    return <Resolved />;
  }
  const LazyComponent = entry.Component;
  return (
    <Suspense fallback={<><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>}>
      <LazyComponent />
    </Suspense>
  );
}
