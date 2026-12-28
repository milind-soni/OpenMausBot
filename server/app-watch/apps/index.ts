import type { WatchedApp } from "../types.ts";
import { mail } from "./mail.ts";

export function watchedApp(app: string): WatchedApp | null {
  return [mail].find((one) => one.apps.includes(app)) ?? null;
}
