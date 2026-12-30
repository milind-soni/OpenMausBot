import type { AppEventCatalog, AppEventType } from "../../shared/app-triggers.ts";
import { triggerRecipe, TRIGGER_RECIPES, type TriggerRecipe } from "../../shared/trigger-recipes.ts";
import type { AppTriggerManager } from "../app-triggers.ts";
import { refusalFor } from "../host/bot-access-gate.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { webhookCredential } from "../webhook-ingress.ts";
import type { WebhookManager } from "../webhooks.ts";
import { PASS, type RouteHandler } from "./table.ts";

const PATH = "/api/trigger-recipes";
const MAX_TARGET = 200;
const MAX_PROMPT = 20_000;

export interface TriggerRecipeRouteDeps {
  store: Pick<Store, "bot">;
  webhooks: Pick<WebhookManager, "create">;
  appTriggers: {
    manager: Pick<AppTriggerManager, "create">;
    catalog(bot: BotRecord, app?: string): Promise<AppEventCatalog>;
  };
  mayEdit(auth: RequestAuth, botId: string): boolean;
  /** On a team, the person a webhook made by this request is the work of. */
  maker?(auth: RequestAuth): string | undefined;
  webhookBase(): string;
}

function matchEvent(events: AppEventType[], recipe: TriggerRecipe): AppEventType | undefined {
  if (recipe.event) return events.find((event) => event.event === recipe.event || event.name === recipe.event);
  const wanted = recipe.eventMatch?.trim().toLowerCase();
  if (!wanted) return undefined;
  return events.find((event) => `${event.event} ${event.name} ${event.description}`.toLowerCase().includes(wanted));
}

function channelField(event: AppEventType): string | undefined {
  return event.configFields.find((field) => /channel|conversation/i.test(field.name))?.name;
}

/** The recipe's own instructions, the person's notes and the scope line, kept within what an automation accepts: the
 * notes give way first, so the scope line and the untrusted-payload clause survive. */
function recipePrompt(recipe: TriggerRecipe, target: string, custom: string): string {
  const scope = `\n\nScope (${recipe.provider === "github" ? "repository or branch" : "channel"}): ${target}`;
  const notes = custom.trim().slice(0, Math.max(0, MAX_PROMPT - recipe.instructions.length - scope.length - 2));
  const base = notes ? `${recipe.instructions}\n\n${notes}` : recipe.instructions;
  return `${base}${scope}`.slice(0, MAX_PROMPT);
}

/** `owner/repository` and the branch after a colon; a colon-less target that is not `owner/repository` is the branch
 * alone, so a push recipe scoped to `main` does not start a run for every branch. A target that names no repository
 * filters nothing, so no event is lost. */
function splitTarget(target: string): { repository: string; branch: string } {
  const colon = target.indexOf(":");
  const named = (colon === -1 ? target : target.slice(0, colon)).trim();
  const repository = /^[\w.-]+\/[\w.-]+$/.test(named) ? named : "";
  return { repository, branch: colon === -1 ? (repository ? "" : target.trim()) : target.slice(colon + 1).trim() };
}

/** What a delivery's payload must carry before it may start a run, so an event the recipe excludes never becomes one. */
function recipePayloadFilter(recipe: TriggerRecipe, target: string): Record<string, string> | undefined {
  const filter: Record<string, string> = { ...recipe.payloadFilter };
  const { repository, branch } = splitTarget(target);
  if (repository) filter["repository.full_name"] = repository;
  if (branch && recipe.scope === "repository-branch") filter.ref = `refs/heads/${branch}`;
  return Object.keys(filter).length ? filter : undefined;
}

export function createTriggerRecipeRoutes(deps: TriggerRecipeRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== PATH) return PASS;
    if (method === "GET") return json(res, 200, { recipes: TRIGGER_RECIPES });
    if (method !== "POST") return PASS;

    const parsed: unknown = await readBody(req);
    if (!parsed || typeof parsed !== "object") return json(res, 400, { error: "Send a JSON object." });
    const body = parsed as {
      recipeId?: unknown; botId?: unknown; target?: unknown; prompt?: unknown; runOn?: unknown;
    };
    const recipe = typeof body.recipeId === "string" ? triggerRecipe(body.recipeId) : undefined;
    if (!recipe) return json(res, 404, { error: "No such trigger recipe." });
    if (typeof body.botId !== "string" || !body.botId) return json(res, 400, { error: "Choose a bot." });
    const bot = deps.store.bot(body.botId);
    if (!bot) return json(res, 404, userError("serverError.bot.missing"));
    if (!deps.mayEdit(auth, bot.id)) return json(res, 403, refusalFor(bot.name, "edit"));
    const target = typeof body.target === "string" ? body.target.trim().slice(0, MAX_TARGET) : "";
    if (recipe.targetRequired && !target) return json(res, 400, { error: `${recipe.targetKey} is required.` });
    const prompt = typeof body.prompt === "string" ? body.prompt.slice(0, MAX_PROMPT) : "";
    const runOn = body.runOn === "cloud" ? "cloud" : "maus";
    const instructions = recipePrompt(recipe, target, prompt);

    if (recipe.kind === "webhook") {
      const payloadFilter = recipePayloadFilter(recipe, target);
      const created = deps.webhooks.create({
        name: recipe.defaultName,
        prompt: instructions,
        botId: bot.id,
        runOn,
        enabled: false,
        verificationPending: true,
        eventTypes: [...(recipe.eventTypes ?? [])],
        ...(payloadFilter ? { payloadFilter } : {}),
      }, deps.maker?.(auth));
      return json(res, 201, {
        recipe,
        kind: "webhook",
        trigger: created.webhook,
        credential: webhookCredential(deps.webhookBase(), created.webhook.endpointId, created.secret),
        verification: "Send a sample event to the address, then turn the automation on in Automations.",
      });
    }

    const catalog = await deps.appTriggers.catalog(bot, "slack");
    const slack = catalog.apps.find((app) => app.app === "slack");
    const event = slack ? matchEvent(slack.events, recipe) : undefined;
    if (!event) {
      const reason = catalog.unavailable ?? slack?.error ?? "Slack app events are not available from this workspace.";
      return json(res, 409, { error: `No matching Slack event is available. ${reason}` });
    }
    const field = channelField(event);
    const required = event.configFields.filter((one) => one.required && one.name !== field);
    if (required.length) {
      return json(res, 409, {
        error: `${event.name} also needs ${required.map((one) => one.name).join(", ")}. Use the App event editor for this event.`,
      });
    }
    const config = field && target ? { [field]: target } : {};
    const trigger = await deps.appTriggers.manager.create({
      botId: bot.id, name: recipe.defaultName, prompt: instructions, app: "slack", event: event.event,
      ...(Object.keys(config).length ? { config } : {}), runOn, enabled: false, verificationPending: true,
    });
    return json(res, 201, {
      recipe,
      kind: "app",
      trigger,
      verification: "Run Test in Automations, then turn the automation on after its test event arrives.",
    });
  };
}
