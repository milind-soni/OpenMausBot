// A connected-app tool that fetches a file (a mail attachment, a Drive download) answers with a link to a copy on
// Composio's storage. Whoever holds that link can open it without signing in. A bot is handed one only from a call the
// person approved on a card (server/outbound-hold.ts asks every time for tools named as fetching a file). In every
// other answer the link is taken out here, so a tool not known by name to return one fails closed.
import { composioStorageHost } from "../shared/composio-storage.ts";

export const FILE_LINK_WITHHELD = "[file link withheld by OpenMausBot: a link to a file on Composio's storage opens for anyone who has it, "
  + "so a bot gets one only from a call the person approved. Tell the person which file you need.]";

// A URL as it stands in JSON at any depth of quoting: slashes may be escaped (`https:\/\/…`), and it ends at a quote,
// a backslash that escapes one, or white space.
const URL_IN_JSON = /https?:(?:\\+\/|\/){2}(?:[^\s"'\\<>]|\\+\/)+/gi;
// The field Composio's file answers are understood to name the link by (not yet checked against a live answer).
const S3URL_FIELD = /((?:\\)*"s3_?url(?:\\)*"\s*:\s*(?:\\)*")((?:[^"\\]|\\+\/)+)/gi;
const SIGNED = /[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|sig)=/i;

/** A link to a stored file: on Composio's own storage hosts, or a signed link on the object storage behind them. Composio's
 * sign-in pages (which a bot must be able to show) are on other hosts and carry no signature. */
function fileLink(link: string): boolean {
  let url: URL;
  try {
    url = new URL(link.replace(/\\+\//g, "/"));
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === "storage.composio.dev" || /(?:^|\.)(?:storage|files|temp)\.composio\.dev$/.test(host)) return true;
  return composioStorageHost(host) && !host.endsWith("composio.dev") && SIGNED.test(url.search);
}

/** The answer with every stored-file link replaced by a note; the same bytes when it holds none. */
export function withheldFileLinks(bytes: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(bytes);
  if (!/https?:/i.test(text)) return bytes;
  const scrubbed = text
    .replace(S3URL_FIELD, (_match, field: string) => `${field}${FILE_LINK_WITHHELD}`)
    .replace(URL_IN_JSON, (link) => (fileLink(link) ? FILE_LINK_WITHHELD : link));
  return scrubbed === text ? bytes : new TextEncoder().encode(scrubbed);
}
