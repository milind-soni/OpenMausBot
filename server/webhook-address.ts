// A webhook automation's private address, given to the bot that owns it (or a Chief of Staff that manages that bot) so
// it can set up the app that sends to it. Never in a turn a guest or an outside event drives: event data must not be able
// to fetch the address and send it on. It travels only in that tool result; transcripts and logs mask it (shared/redact.ts).
import { canManage, type RosterMember } from "./peer-roster.ts"; import { chiefLevel } from "./chief-level.ts";
import { webhookCredential, webhookReach } from "./webhook-ingress.ts";
import type { WebhookManager } from "./webhooks.ts";
import type { WebhookReach } from "../shared/webhooks.ts";

export interface AddressAsk {
  from: RosterMember;
  owner: RosterMember;
  /** A Cloud turn its owner did not drive. */
  guestDriven: boolean;
  /** A run a webhook or app event started, or work one handed on. */
  outsideDriven: boolean;
}

export type WebhookAddress = { url: string; endpoint: string; githubUrl: string; bearer: string; note: string } | { unavailable: string };

const notFromOutside = (senders: string) =>
  `Only ${senders} can send to this address. GitHub, Stripe and other services on the internet cannot reach it: never set it up there or tell the person to, and say so plainly if that is what they want. For those, use when "app_event" if trigger_info action "events" lists the app, or tell the person this automation has to run on MausBot Cloud or on a server with a public address.`;
const NOTE_FOR_REACH: Record<WebhookReach, string> = {
  computer: notFromOutside("scripts and apps on the computer running OpenMausBot"),
  network: notFromOutside("devices on the same network as the computer running OpenMausBot"),
  internet: "For GitHub, use githubUrl as Payload URL, application/json as Content type, and bearer as Secret. Do not append /github to url or Copy address; those may contain the secret. Obtain bearer separately from this private tool result. Select the requested GitHub events; put action and branch conditions in the automation's instructions.",
};

/** What a bot is told about addresses under `baseUrl` when no outside service can reach them, else null. */
export function localAddressNote(baseUrl: string): string | null {
  const reach = webhookReach(baseUrl);
  return reach === "internet" ? null : NOTE_FOR_REACH[reach];
}

export function addressRefusal(ask: AddressAsk): string | null {
  if (ask.guestDriven) return "Only the Cloud's owner gets an automation's address. Tell the person to ask from their own conversation.";
  if (ask.outsideDriven) return "A run that an outside event started never gets an automation's address. If it is needed, the person can ask in their own chat.";
  if (ask.from.id === ask.owner.id || (chiefLevel(ask.from) && canManage(ask.from, ask.owner))) return null;
  return `Only ${ask.owner.name}, which owns this automation, or a Chief of Staff gets its address.`;
}

/** Null when no webhook has that id. A webhook from before addresses were kept that an app already reached stays unreadable. */
export function webhookAddress(webhooks: Pick<WebhookManager, "currentSecret">, id: string, baseUrl: string): WebhookAddress | null {
  const current = webhooks.currentSecret(id, true);
  if (!current) return null;
  if (!current.secret) {
    return { unavailable: "This automation's address was made before OpenMausBot kept addresses, and an app already sends to it, so it can't be shown again. Ask the person to use Copy address on the automation's card, or Replace address there for a new one." };
  }
  const credential = webhookCredential(baseUrl, current.webhook.endpointId, current.secret);
  return {
    url: credential.url,
    endpoint: credential.endpointUrl,
    githubUrl: `${credential.endpointUrl}/github`,
    bearer: credential.secret,
    note: `Paste url into the setup of the app that sends to this automation, and nowhere else: never repeat it in chat, notes, files or messages to other bots. An app that can't take the full address sends to endpoint with the header "Authorization: Bearer <bearer>". ${NOTE_FOR_REACH[webhookReach(baseUrl)]}`,
  };
}

/** The address for a trigger create result or a trigger_info request: the address, or why this turn does not get it. */
export function addressFor(ask: AddressAsk, webhooks: Pick<WebhookManager, "currentSecret">, id: string, baseUrl: string):
  { address: WebhookAddress } | { addressRefused: string } | Record<string, never> {
  const refused = addressRefusal(ask);
  if (refused) return { addressRefused: refused };
  const address = webhookAddress(webhooks, id, baseUrl);
  return address ? { address } : {};
}
