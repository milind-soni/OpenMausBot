/** The ports `pnpm dev` may use. An installed app's browser gate refuses all of them, so an override cannot open a
 * dev server (which trusts a local browser as its owner) to a bot's browser. */
export const DEV_SERVER_PORTS = Object.freeze({ first: 18890, last: 18998 });
export const DEV_UI_PORTS = Object.freeze({ first: 5290, last: 5299 });

export function devPortsIn(window: { first: number; last: number }): number[] {
  return Array.from({ length: window.last - window.first + 1 }, (_, n) => window.first + n);
}
