/** The token as a request can carry it. Security: `Headers` quotes the whole of a value it can't send, so a broken token
 * is refused here, in words that don't repeat it. */
export function sendable(token: string): string {
  const given = token.trim();
  if (/^[\w.~+/=-]+$/.test(given)) return given;
  throw new TypeError("The token has a space, a line break or another character that no token has. Copy it again");
}
