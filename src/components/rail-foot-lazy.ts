import { lazyScreen } from "./lazy-screens";

// The window rail's foot reads the account menu's plan, update and Help rows: loaded once the rail's own page is up, so
// its boot leaves the app's store and settings out. Not in lazy-views: the account menu imports that file, and the foot
// imports the account menu, so a test runner that loads modules one import at a time could hand a second importer of
// the account menu a half-loaded copy while the foot is loading.
export const RailFoot = lazyScreen("RailFoot", async () => (await import("./RailFoot")).RailFoot);
