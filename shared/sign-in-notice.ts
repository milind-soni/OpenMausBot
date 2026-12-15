export const SIGNED_IN_AGAIN = "chat.notice.signedInAgain";

/** A Cloud's failed turn whose AI was never signed in there: `name` is that AI. A row says "resends" only while the
 * Cloud holds the person's message to send again once the AI is signed in. */
export const CLOUD_NOT_SIGNED_IN = { plain: "chat.notice.cloudNotSignedIn", resends: "chat.notice.cloudNotSignedInResends" } as const;

/** Which Cloud sign-in row a failed turn's row is, or null for any other row. */
export function cloudSignInRow(tool: { setup?: boolean; nameCode?: string } | undefined): "plain" | "resends" | null {
  if (!tool?.setup) return null;
  return tool.nameCode === CLOUD_NOT_SIGNED_IN.plain ? "plain" : tool.nameCode === CLOUD_NOT_SIGNED_IN.resends ? "resends" : null;
}

/** A signed-out notice (signing in fixes it), or the same row once its AI is signed in again: Retry stays on the turn it
 * follows. */
export function signInNotice(row: { kind: string; tool?: { name: string; setup?: boolean; nameCode?: string } }): boolean {
  return row.kind === "activity" && Boolean(row.tool) && (row.tool!.nameCode === SIGNED_IN_AGAIN || (row.tool!.setup === true && row.tool!.name.startsWith("notice:")));
}
