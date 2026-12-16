// A connected-app tool that fetches a file (a mail attachment, a Drive download) answers with a link to a copy Composio
// staged on its own storage. Whoever holds that link can open it without signing in. A bot is handed one only from a
// call the person approved: on a card (below Full access server/outbound-hold.ts asks every time for tools named as
// fetching a file), or by Full access on their own Composio key. In every other answer the link is taken out here, so a
// tool not known by name to return one fails closed.
// Only Composio's staged copies: a link an app gives to a file of its own (a notes app's image on its own storage) is
// that app's answer and is left as it is.
import { composioStorageHost } from "../shared/composio-storage.ts";

export const FILE_LINK_WITHHELD = "[file link withheld by OpenMausBot: Composio staged a copy of this file behind a link that opens for "
  + "anyone who has it, so a bot gets one only from a call the person approved. Tell the person which file you need.]";

// Every pattern here runs on text an outside party may have written (a mail body inside an answer), on the server's one
// thread. Each starts at a literal and repeats only single characters or a backslash run closed by a literal, so its
// time grows with the text, never with its square (connector-file-links.test.ts times them on hostile repeats).

// An `&` as JSON or HTML may write it inside a link.
const AMPERSAND = String.raw`(?:&amp;|\\+u0026)`;
// A URL as it stands in JSON at any depth of quoting: slashes may be escaped (`https:\/\/…`), and it ends at a quote,
// a backslash that escapes one, or white space.
const URL_IN_JSON = new RegExp(String.raw`https?:(?:\\+\/|\/){2}(?:[^\s"'\\<>]|\\+\/|${AMPERSAND})+`, "gi");
// The field Composio's file answers are understood to name the link by (not yet checked against a live answer).
const S3URL_FIELD = /("s3_?url\\*"\s*:\s*\\*")((?:[^"\\]|\\+\/|\\+u0026)+)/gi;
// An `&` as HTML writes it, by name or by number (`&#38;`, `&#x26;`).
const HTML_AMPERSAND = /&(?:amp|#0{0,4}38|#x0{0,4}26);/gi;
/** The longest link that is read part by part. */
const LINK_READ_MAX = 8_192;
const SIGNED = /[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|sig)=/i;
/** Nothing is scanned unless one of these is somewhere in the answer: every link taken out names one. */
const MARKERS = ["composio", "r2.cloudflarestorage.com", "s3url", "s3_url"];

/** A link to a copy Composio staged: on its own storage hosts, or a signed link on the object storage behind them (its
 * R2 buckets, or an S3 bucket named for it). Composio's sign-in pages (which a bot must be able to show) carry no
 * signature and are on other hosts. */
function stagedFileLink(link: string): boolean {
  // Security: no real link is this long, so one that is (a link an outside party padded) is never normalised or
  // parsed: it is withheld whole when it names the storage anywhere, and left as it is when it names none.
  if (link.length > LINK_READ_MAX) {
    const lower = link.toLowerCase();
    return lower.includes("composio") || lower.includes("r2.cloudflarestorage.com");
  }
  let url: URL;
  try {
    // Each backslash run is consumed once, whatever follows it: a replace that wants a `/` after the run would start
    // again at every backslash of a run that has none.
    url = new URL(link
      .replace(/\\+(\/|u0026)?/gi, (run, tail?: string) => (tail === "/" ? "/" : tail ? "&" : run))
      .replace(HTML_AMPERSAND, "&"));
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (/(?:^|\.)(?:storage|files|temp)\.composio\.dev$/.test(host)) return true;
  if (host.endsWith("composio.dev") || !composioStorageHost(host) || !SIGNED.test(url.search)) return false;
  return host.endsWith(".r2.cloudflarestorage.com") || `${host}${url.pathname}`.toLowerCase().includes("composio");
}

/** The answer with every link to a staged file replaced by a note; the same bytes when it holds none. */
export function withheldFileLinks(bytes: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(bytes);
  const lower = text.toLowerCase();
  if (!lower.includes("http") || !MARKERS.some((marker) => lower.includes(marker))) return bytes;
  const scrubbed = text
    .replace(S3URL_FIELD, (_match, field: string) => `${field}${FILE_LINK_WITHHELD}`)
    .replace(URL_IN_JSON, (link) => (stagedFileLink(link) ? FILE_LINK_WITHHELD : link));
  return scrubbed === text ? bytes : new TextEncoder().encode(scrubbed);
}
