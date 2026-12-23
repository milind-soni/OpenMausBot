// The place a launch opens: the one on screen when the app last closed. One that can't open now falls back without a
// dialog: to My Cloud, and when My Cloud doesn't run either, to This Mac. A workspace of this computer's own opens only
// through `profiles`, so one runs at a time and the frozen copy is never one of them. A server saved by hand opens only
// where this app is signed in: one whose page would ask the window to pair, or this computer's own server under another
// address, is never what the app opens to unasked.
import { DEFAULT_PROFILE } from "./clean-workspace.mjs";

/**
 * @param {{
 *   home: { refresh(): Promise<{ kind: string }>, show(options?: object): Promise<unknown>, opensNow(ask: unknown): boolean | null },
 *   places: { remembered(): any, remember(place: null): void },
 *   profiles: { open(id: string): Promise<boolean | null>, stayed?(): string | null } | null,
 *   server(id: string): Promise<boolean | "own" | "sign-in">,
 *   ensureWindow(): void,
 *   log?(line: string): void,
 * }} deps `home`: the home window. `profiles`: the workspaces of this computer's own, null where there are
 * none; `stayed()`, the one that is this computer's own copy now (one-home-stayed.mjs), opens when nothing else is remembered. `server(id)`: opens the server saved by hand under that id without a dialog, false when it isn't saved or doesn't
 * answer in a short wait, "sign-in" when it answers but this app isn't signed in there, "own" when it is this computer's
 * own server (saved-server.mjs reopenSavedServerAtLaunch). `ensureWindow()`: makes the main window if there is none.
 * @returns {Promise<"remembered" | "cloud" | "this-mac" | "home">} where the window went: the remembered place, My Cloud
 * instead of it, This Mac instead of both, or home as worked out with nothing remembered (or nobody signed in).
 */
export async function openStartPlace({ home, places, profiles, server, ensureWindow, log = () => {} }) {
  const { kind } = await home.refresh();
  const stayed = profiles?.stayed?.() ?? null;
  const last = places.remembered() ?? (stayed ? { profile: stayed } : null);
  if (!last) { await home.show(); return "home"; }
  // This computer's own copy needs no sign-in: it opens as This Mac does, whoever is signed in.
  if (stayed && last.profile === stayed && (await opensProfile(stayed))) return "remembered";
  // A server saved by hand belongs to this computer, not to an account: it reopens even when nobody is signed in.
  const saved = typeof last.server === "string" ? await server(last.server).catch(() => false) : false;
  if (saved === true) return "remembered";
  // It answers, but its page would only ask this window to pair: home as worked out, and the place waits until this app
  // is signed in there. This computer's own server under another address is never a place of its own: it is forgotten.
  if (saved === "sign-in" || saved === "own") {
    log(`start: the server open last time ${saved === "own" ? "is this computer's own" : "needs this app to sign in"}; home instead`);
    if (saved === "own") places.remember(null);
    await home.show();
    return "home";
  }
  // Signed out, nothing else of the account's opens: home shows as ever, and the place waits for the person to be back.
  if (home.opensNow("cloud") === null) { await home.show(); return "home"; }
  if (typeof last.server !== "string" && (await reopens(last))) return "remembered";
  log(`start: the place open last time can't open now (${Object.keys(last)[0]}); My Cloud instead`);
  places.remember(null);
  if (kind === "cloud" && home.opensNow("cloud") === false && (await opensProfile(DEFAULT_PROFILE))) return "this-mac";
  await home.show();
  return "cloud";

  async function opensProfile(id) {
    if (!profiles || (await profiles.open(id)) !== true) return false;
    ensureWindow();
    return true;
  }

  async function reopens(place) {
    if (typeof place.profile === "string") return opensProfile(place.profile);
    if (!home.opensNow(place)) return false;
    await home.show();
    return true;
  }
}
