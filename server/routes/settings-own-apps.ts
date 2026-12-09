// Settings → Apps on a Team Cloud. An app the team hasn't connected is the admin's own, like any member's, unless an
// admin chose the team for it; its status, Connect and removal then all go to that person's own installation.
// Security: a person's own connection is only ever read or changed from that person's own session.
import type * as Composio from "../composio.ts";
import type { ConnectorServiceState } from "../composio.ts";
import { canonicalToolkitSlug } from "../composio-project.ts";
import type { RequestAuth } from "../request-auth.ts";
import { connectOwnApp, sessionPerson, type OwnAppDeps } from "./team-connections.ts";

type Answer = { status: number; body: unknown };
export type SettingsAppState = ConnectorServiceState & { own?: true };

export interface SettingsAppsDeps extends Omit<OwnAppDeps, "composio"> {
  composio: Pick<typeof Composio, "authorizeService" | "connectedServices" | "removeService">;
}

const NOT_CONNECTED: ConnectorServiceState = { connected: false, pending: false, status: "", accounts: [] };

export function createSettingsApps(deps: SettingsAppsDeps) {
  const own = (auth: RequestAuth) => (deps.host.team && deps.host.ownAppsPossible() ? sessionPerson(auth) : null);
  const personal = (slug: string) => deps.host.scopes.scope("app", canonicalToolkitSlug(slug)) === "person";

  return {
    /** Connect from Settings: this person's own sign-in, or null where the app is the team's. */
    async authorize(auth: RequestAuth, slug: string, alias?: string | null): Promise<Answer | null> {
      const who = own(auth);
      if (!who) return null;
      const scope = await deps.host.settingsScope(slug);
      if (scope === null) return { status: 503, body: { error: "Couldn't read which apps the team has connected. Try again in a minute." } };
      return scope === "person" ? connectOwnApp(deps, who, canonicalToolkitSlug(slug), alias) : null;
    },

    /** The team's states, each `person` app's replaced by this person's own. For the connected listing (`listing`),
     * their own connected apps are added and the team's entry for a `person` app dropped. `ownApps` says a Connect can
     * be theirs. */
    async status<S extends { connected: boolean }>(auth: RequestAuth, team: Record<string, S>, listing = false): Promise<{ services: Record<string, S | SettingsAppState>; ownApps?: true }> {
      const who = own(auth);
      if (!who) return { services: team };
      const mine = listing ? deps.host.personApps() : Object.keys(team).filter(personal);
      const access = mine.length ? deps.host.people.appsAccess(who.person) : null;
      const states = access ? await deps.composio.connectedServices(...deps.host.via(access)).catch(() => null) : null;
      const services: Record<string, S | SettingsAppState> = listing ? Object.fromEntries(Object.entries(team).filter(([slug]) => !personal(slug))) : { ...team };
      for (const slug of mine) {
        const state = states?.[canonicalToolkitSlug(slug)];
        if (listing ? state?.connected || state?.pending : true) services[slug] = { ...(state ?? NOT_CONNECTED), own: true };
      }
      return { services, ownApps: true };
    },

    /** Disconnecting an app or one of its accounts: their own connection of it goes whole, or null where it is the team's. */
    async remove(auth: RequestAuth, slug: string): Promise<Answer | null> {
      const who = own(auth);
      if (!who || !personal(slug)) return null;
      const access = deps.host.people.appsAccess(who.person);
      if (access) {
        const [asThem, installation] = deps.host.via(access);
        await deps.composio.removeService(asThem, canonicalToolkitSlug(slug), installation);
      }
      return { status: 200, body: { ok: true } };
    },
  };
}
