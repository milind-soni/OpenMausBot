// The desktop Apps page's one-click hosted MCP apps (shared/hosted-mcp-apps.ts), as a paired phone offers them. Each
// offer is matched and named here, because a phone sees only an address's origin and AdPlug's endpoints share one.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { HOSTED_MCP_APPS, hostedMcpApp, hostedServerName } from "../shared/hosted-mcp-apps.ts";
import { serverLine } from "./server-lines.ts";

export type HostedAppOffer = {
  id: string;
  label: string;
  description: string;
  notice: string;
  partner: boolean;
  signUp?: string;
  /** Its logo's key in `logos`, the logo folder's name; none for an app with a glyph. */
  logo?: string;
} & ({ server: string } | { add: { name: string; url: string } });

/** Each logo once (AdPlug's endpoints share one), as `data:image/png;base64,…`, under the key its offers name. */
export type HostedAppOffers = { apps: HostedAppOffer[]; logos: Record<string, string> };

const here = dirname(fileURLToPath(import.meta.url));
const logoCache = new Map<string, string | undefined>();

/** A logo folder's PNG as a data URI, read once: beside the bundled server (scripts/bundle-server.mjs copies it), else
 * the checkout's src/assets. */
function logoOf(folder: string): string | undefined {
  if (!logoCache.has(folder)) {
    const file = [join(here, "hosted-app-logos", `${folder}.png`), join(here, "..", "src", "assets", folder, "logo.png")].find((candidate) => existsSync(candidate));
    logoCache.set(folder, file && `data:image/png;base64,${readFileSync(file).toString("base64")}`);
  }
  return logoCache.get(folder);
}

/** Every app a browser sign-in alone adds, in table order: a key app (Vapi, Telnyx) needs a pasted key, which a phone
 * never sends. `server` names the configured server at the app's exact address; otherwise `add` is the name and address
 * to add it under. */
export function hostedAppOffers(servers: ReadonlyArray<{ name: string; type?: string; url?: string }>, language: string | undefined): HostedAppOffers {
  const logos: Record<string, string> = {};
  const apps = HOSTED_MCP_APPS.flatMap((app): HostedAppOffer[] => {
    if ("key" in app) return [];
    const configured = servers.find((server) => hostedMcpApp(server) === app);
    const logo = "logo" in app.icon && logoOf(app.icon.logo) ? app.icon.logo : undefined;
    if (logo) logos[logo] = logoOf(logo)!;
    return [{
      id: app.id,
      label: app.label,
      description: serverLine(language, app.description),
      notice: serverLine(language, app.notice),
      partner: "partner" in app,
      ...("signUp" in app ? { signUp: app.signUp } : {}),
      ...(logo ? { logo } : {}),
      ...(configured ? { server: configured.name } : { add: { name: hostedServerName(app, servers), url: app.url } }),
    }];
  });
  return { apps, logos };
}
