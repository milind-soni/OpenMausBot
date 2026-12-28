import { t } from "@/lib/i18n";

const MAX_SOURCES = 5;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;
const PRIVATE_HOST = /(?:^|\.)(?:localhost|local|internal|intranet|lan|corp|home|arpa|onion|test|invalid|example|nip\.io|sslip\.io|localtest\.me|lvh\.me|tailscale\.net|ts\.net|bit\.ly|t\.co|tinyurl\.com)$/i;
const PRIVATE_PART = /(?:^|[./_-])(?:account|admin|api|auth|bearer|callback|checkout|dashboard|download|edit|invite|join|login|logout|mail|oauth|password|private|reset|secret|session|share|signin|signout|token|unsubscribe|webhook)(?:$|[./_-])|[a-z0-9_]{25,}|\d{9}|[a-f0-9]{8}-[a-f0-9]{4}-/i;

// Treat URLs as untrusted data. Never carry credentials, query strings, fragments, ports or encoded paths into a scheduled task.
function sourceUrl(raw: string): string | undefined {
  if (raw.length > 320 || PRIVATE_PART.test(raw)) return undefined;
  const parts = /^https:\/\/([a-z0-9.-]+)(\/[a-z0-9._~/-]*)?$/i.exec(raw);
  const host = parts?.[1]?.toLowerCase();
  const path = parts?.[2] ?? "/";
  if (!host || host.length > 253 || !DOMAIN.test(host) || PRIVATE_HOST.test(host) || host.includes("xn--")) return undefined;
  if (path.includes("//") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return undefined;
  return "https://" + host + path;
}

export function changeSources(text: string): string[] {
  if (text.length > 40_000 || !/https:\/\//i.test(text)) return [];
  const sources = new Set<string>();
  let fence = "";
  for (const line of text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence || /^\s*>|^ {4}|^\t|!\[|`/.test(line)) continue;
    for (const match of line.matchAll(/(?:^|[\s(<|])(https:\/\/[^\s<>|)]+)/gi)) {
      const url = sourceUrl((match[1] ?? "").replace(/[.,;!*]+$/, ""));
      if (url) sources.add(url);
      if (sources.size === MAX_SOURCES) return [...sources];
    }
  }
  return [...sources];
}

export function changeAlertName(sources: readonly string[]): string {
  const host = sources[0]?.split("/")[2]?.replace(/^www\./, "");
  return sources.length === 1 && host ? t("changeAlert.site", { host }).slice(0, 80) : t("changeAlert.name");
}

export function changeAlertPrompt(sources: readonly string[]): string {
  return t("changeAlert.instructions", { sources: sources.join("\n"), quiet: "NOTHING NEW" });
}
