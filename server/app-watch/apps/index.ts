import type { WatchedApp } from "../types.ts";
import { mail } from "./mail.ts";

export const watchedApps: readonly WatchedApp[] = [mail];

export function watchedApp(app: string): WatchedApp | null {
  return watchedApps.find((one) => one.apps.includes(app)) ?? null;
}
