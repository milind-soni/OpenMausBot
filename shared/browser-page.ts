/** The `page` a send carries from MausBot: a longer field is refused whole, so the extension trims to these first. */
export const BROWSER_PAGE_LIMITS = { text: 40_000, selection: 10_000, description: 1_000, title: 500, url: 4_096 } as const;
