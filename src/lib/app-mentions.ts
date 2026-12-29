import { APP_MENTIONS_MAX } from "../../shared/app-mentions";
import { EMAIL_SLUG } from "../../shared/email";
import { resolveMentions } from "../../shared/room-mentions";
import type { ConnectorScope } from "../../shared/connector-scopes";
import type { IconCard } from "@/components/ServiceIcon";

export type AppMention = { slug: string; card: IconCard };

/** The connected apps this bot may use, as rows of the @ list. `reach`: the bot's engine has the connected-apps tools
 * and the Email ones. A name a bot or teammate already has stays theirs. */
export function appMentionChoices(
  apps: readonly { slug: string; label: string; scope: ConnectorScope | null; card: IconCard }[],
  reach: { composioMcp?: boolean; emailMcp?: boolean } | undefined,
  taken: readonly { name: string }[],
): Array<{ id: string; name: string; app: AppMention }> {
  const names = new Set(taken.map((one) => one.name.trim().toLowerCase()));
  const reachable = (slug: string) => (slug === EMAIL_SLUG ? reach?.emailMcp : reach?.composioMcp) === true;
  return apps
    .filter((app) => app.scope !== null && reachable(app.slug) && app.label.trim() && !names.has(app.label.trim().toLowerCase()))
    .map((app) => ({ id: `app:${app.slug}`, name: app.label.trim(), app: { slug: app.slug, card: { ...app.card, slug: app.slug } } }));
}

/** The slugs of the apps a line @-tags, in the order it names them. `others`: the other names the line can tag, so
 * "@Gmail Helper" stays a bot of that name and does not tag Gmail. */
export function taggedApps(text: string, choices: readonly { name: string; app: AppMention }[], others: readonly { name: string }[] = []): string[] {
  const peers = [...choices.map((choice) => ({ id: choice.app.slug, name: choice.name, app: true })), ...others.map(({ name }) => ({ id: undefined, name, app: false }))];
  return resolveMentions(text, peers).bots.flatMap((one) => (one.app && one.id ? [one.id] : [])).slice(0, APP_MENTIONS_MAX);
}

/** A send's `apps` field: the tagged apps' slugs, or nothing when the line tags none. */
export function appsField(text: string, choices: readonly { name: string; app: AppMention }[], others: readonly { name: string }[] = []): { apps?: string[] } {
  const apps = taggedApps(text, choices, others);
  return apps.length ? { apps } : {};
}
