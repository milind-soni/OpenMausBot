// The MCP proxy decodes a proxy URL's credentials when it builds its Basic header, and the mail sign-in decodes the
// SMTP URL's. A literal percent sign that is not an escape throws there, so this names the variable before that failure
// reads only as "URI malformed" in a child process's log.
import type { DoctorCheck, Finding } from "../types.ts";

export type Environment = (name: string) => string | undefined;

export const ENV_URL_VARIABLES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "OMB_SIGNIN_SMTP_URL"];

function brokenEscape(value: string): boolean {
  try {
    decodeURIComponent(value);
    return false;
  } catch {
    return true;
  }
}

/** Reads the environment at the moment it runs, so a test can answer with its own values. */
export function envUrlsCheck(read: Environment = (name) => process.env[name]): DoctorCheck {
  return {
    id: "env-urls",
    title: "Proxy and mail URLs in the environment",
    looksAt: "the proxy variables and OMB_SIGNIN_SMTP_URL",
    check(): Finding {
      for (const name of ENV_URL_VARIABLES) {
        const raw = read(name)?.trim();
        if (!raw) continue;
        let url: URL;
        // A value this cannot read is left alone: the doctor reports what it can prove, and a variable it cannot parse
        // is not something it may guess about.
        try { url = new URL(raw); } catch { continue; }
        if (!brokenEscape(url.username) && !brokenEscape(url.password)) continue;
        return {
          status: "problem",
          summary: `${name} holds a percent sign in its credentials that is not a valid escape, so connecting through it fails.`,
          instruction: `Write a literal percent sign as %25 in ${name}, or move the credentials out of the URL.`,
        };
      }
      return { status: "ok", summary: "the proxy and mail URLs in the environment carry no broken escape." };
    },
  };
}