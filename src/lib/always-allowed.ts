import { composioActionPhrase } from "@/lib/approval-summary";

export type GrantDetails =
  | { kind: "tool"; tool: string; title: string; server: string; instance: string; fingerprint: string }
  | { kind: "app"; title: string }
  | { kind: "other"; title: string };

const FINGERPRINT = /^[0-9a-f]{16}$/;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const humanized = (name: string) => sentence(name.replace(/_+/g, " ").trim().toLowerCase());

/** A saved grant key (`provider-tool:<AI>:<server>:<tool>:<fingerprint>` or `app-tool:<ACTION>`) in parts; anything else comes back as itself.
 * An AI's id may hold colons, so with more than five parts it is told apart by the known ids, and a boundary they cannot settle shows the raw key. */
export function grantDetails(key: string, instances?: readonly string[]): GrantDetails {
  const other: GrantDetails = { kind: "other", title: key };
  if (key.startsWith("provider-tool:")) {
    const fingerprint = key.slice(key.lastIndexOf(":") + 1);
    if (!FINGERPRINT.test(fingerprint)) return other;
    const body = key.slice("provider-tool:".length, key.lastIndexOf(":"));
    const matches = instances?.filter(id => id && body.startsWith(id + ":"));
    if (matches && matches.length !== 1) return other;
    const known = matches?.[0];
    const plain = body.split(":");
    if (!known && plain.length !== 3) return other;
    const instance = known ?? plain[0] ?? "";
    const [server = "", ...rest] = body.slice(instance.length + 1).split(":");
    const tool = rest.join(":");
    // Only Composio's own tools lead with a toolkit word (COMPOSIO_MULTI_EXECUTE_TOOL); another server's name keeps its verb.
    const title = server === "composio" ? sentence(composioActionPhrase(tool) ?? humanized(tool)) : humanized(tool);
    return instance && server && tool ? { kind: "tool", tool, title, server, instance, fingerprint } : other;
  }
  if (key.startsWith("app-tool:")) {
    const action = key.slice("app-tool:".length);
    return action ? { kind: "app", title: humanized(action) } : other;
  }
  return other;
}
