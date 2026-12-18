import { composioActionPhrase } from "@/lib/approval-summary";

export type GrantDetails =
  | { kind: "tool"; title: string; server: string; instance: string; fingerprint: string }
  | { kind: "app"; title: string }
  | { kind: "other"; title: string };

const FINGERPRINT = /^[0-9a-f]{16}$/;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const humanized = (name: string) => sentence(name.replace(/_+/g, " ").trim().toLowerCase());

/** A saved grant key (`provider-tool:<AI>:<server>:<tool>:<fingerprint>` or `app-tool:<ACTION>`) in parts; anything else comes back as itself. */
export function grantDetails(key: string): GrantDetails {
  const other: GrantDetails = { kind: "other", title: key };
  if (key.startsWith("provider-tool:")) {
    const parts = key.split(":");
    if (parts.length < 5 || !FINGERPRINT.test(parts.at(-1) ?? "")) return other;
    const [, instance = "", server = "", ...rest] = parts;
    const tool = rest.slice(0, -1).join(":");
    // Only Composio's own tools lead with a toolkit word (COMPOSIO_MULTI_EXECUTE_TOOL); another server's name keeps its verb.
    const title = server === "composio" ? sentence(composioActionPhrase(tool) ?? humanized(tool)) : humanized(tool);
    return instance && server && tool ? { kind: "tool", title, server, instance, fingerprint: parts.at(-1) ?? "" } : other;
  }
  if (key.startsWith("app-tool:")) {
    const action = key.slice("app-tool:".length);
    return action ? { kind: "app", title: humanized(action) } : other;
  }
  return other;
}
