/** Composio authorization links expire after ten minutes; reopening the page must not renew the clock. */
export const AUTHORIZATION_LINK_MS = 10 * 60 * 1_000;

/** Composio marks an unfinished account EXPIRED shortly after its link lapses; a waiting card is asked about until it can say so. */
export const SIGN_IN_WATCH_MS = AUTHORIZATION_LINK_MS + 2 * 60 * 1_000;
