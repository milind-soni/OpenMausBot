import { join } from "node:path";
import { ATTACHMENTS_DIR, attachmentExists } from "../attachments.ts";
import { preparePointed } from "../pointed.ts";
import { screenPickSchema } from "../pointed-screen.ts";
import { demonstrationPickSchema } from "../pointed-demonstration.ts";
import { POINT_LIMITS } from "../../shared/app-frame/point.ts";
import { escapeAttribute } from "../../shared/escape-attribute.ts";
import { speechCaller } from "./speech-caller.ts";
import { overtakenQuestions, personWait } from "../../shared/person-wait.ts";
import type { Message } from "../store.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { BotMessageRouteDeps } from "./bot-messages.ts";
import type { RouteContext } from "./table.ts";

const WAITING_CARD_KINDS: ReadonlySet<string> = new Set(["question", "approval", "password", "sign-in"]);

export const CARD_WAITING_BODY = {
  error: "a question, approval, sign-in or credential request is waiting in this conversation, so nothing was sent; answer it, then send again",
  code: "card_waiting",
};

/** A question, approval, sign-in or credential request still open in this conversation, past any rows named in `skip`. */
export const waitsOnCard = (messages: readonly Message[], skip?: ReadonlySet<string>): boolean =>
  messages.some((message) => {
    const wait = personWait(message);
    return wait !== null && WAITING_CARD_KINDS.has(wait.kind) && !skip?.has(wait.messageId);
  });

/** Speech waits on the same cards, except a question the person has since written past. */
const speechWaitsOnCard = (path: readonly Message[]): boolean => waitsOnCard(path, overtakenQuestions(path, false));

const id = z.string().regex(/^[\w-]{16,80}$/);
const target = z.object({ threadId: z.string().regex(/^[\w-]+$/), callId: id }).strict();
const line = target.extend({
  grant: z.string().uuid().optional(),
  audience: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().trim().min(1).max(16000).refine(text => !text.includes("\0")),
  sendId: id,
});

function directAudience(auth: RouteContext["auth"], deps: BotMessageRouteDeps, botId: string, threadId: string,
  caller: NonNullable<ReturnType<typeof speechCaller>>, purpose: string) {
  const { binding, paired } = caller;
  const bot = deps.store.bot(botId);
  const task = deps.store.taskByThread(botId, threadId);
  if (!bot?.name.trim() || bot.id !== botId || !task || task.archivedAt || deps.store.groupByThread(threadId) ||
      !deps.speechAllowed?.(auth, botId, threadId) ||
      deps.cloudGuestSendRefusal(auth, threadId) || speechWaitsOnCard(deps.store.activePath(threadId))) return null;
  const readers = deps.speechReaders?.(threadId);
  if (deps.speechReaders && (!readers?.length || readers.some(p => !p.key || !p.email.trim()))) return null;
  const people = readers?.map(({ name, email }) => ({ name, email })) ?? [];
  const onlyYou = !deps.speechReaders && deps.speechSingleOwner?.() === true;
  const detail = { botId, name: bot.name, threadId, title: task.title, people, ...(onlyYou ? { onlyYou: true as const } : {}) };
  const audience = createHash("sha256").update(JSON.stringify([binding, purpose, detail, readers?.map(p => p.key)])).digest("hex");
  return { ...detail, audience, ...(paired ? { paired: true } : {}) };
}

const preview = target.pick({ threadId: true }).extend({ captureId: id });

const capture = preview.extend({
  audience: line.shape.audience,
  text: z.string().trim().max(16000).refine(text => !text.includes("\0")),
  pointed: z.array(z.union([screenPickSchema, demonstrationPickSchema])).max(POINT_LIMITS.perMessage),
  attachments: z.array(z.string().uuid()),
});

export async function pointDestination(ctx: RouteContext, deps: BotMessageRouteDeps, botId: string) {
  const { auth, req, res, json, readBody } = ctx;
  const caller = speechCaller(auth);
  const signedIn = auth.kind === "session" && auth.via === "cookie" && !auth.session.installation &&
    auth.session.audience !== "guest" && !deps.cloudHome;
  if (!caller || (!caller.paired && !signedIn)) return json(res, 403, { error: "paired device or signed-in desktop required" });
  const result = z.union([preview, capture]).safeParse(await readBody(req));
  if (!result.success) return json(res, 400, { error: "invalid capture destination" });
  const { threadId, captureId } = result.data;
  const destination = () => deps.pointEnabled?.() ? directAudience(auth, deps, botId, threadId, caller, "point:" + captureId) : null;
  const detail = destination();
  if (!detail) return json(res, 409, { code: "point_unavailable" });
  res.setHeader("Cache-Control", "no-store");
  const body = result.data;
  if (!("audience" in body)) return json(res, 200, detail);
  if (detail.audience !== body.audience) return json(res, 409, { code: "point_changed" });
  const pointed = body.pointed.length ? preparePointed(deps.store, threadId, body.pointed) : null;
  const names = body.pointed.flatMap(pick => pick.kind === "screen" ? [pick.picture] : pick.steps.map(step => step.picture))
    .filter((name): name is string => !!name);
  if ((pointed && !pointed.ok) || names.length !== body.attachments.length || (!body.text && !names.length && !body.pointed.some(p => p.kind === "demonstration"))) {
    return json(res, 400, { error: "invalid capture" });
  }
  const files = body.attachments.map(upload => upload + ".jpg");
  const uploadsAvailable = () => files.every(file => deps.ownsPointUpload?.(auth, file) && attachmentExists(file));
  if (!uploadsAvailable()) return json(res, 409, { code: "point_missing" });
  const parts = [body.text];
  for (const [index, file] of files.entries()) {
    parts.push(`<attached-image path="${escapeAttribute(join(ATTACHMENTS_DIR, file))}" name="${escapeAttribute(names[index]!)}" />`);
  }
  try {
    const receipt = await deps.acceptDirectSend({
      botId, threadId, text: parts.filter(Boolean).join("\n\n"), sendId: captureId, personPresent: true,
      trigger: deps.usageTriggerFor(auth), sender: deps.messageSender(auth),
      ...(pointed ? { app: { context: pointed.block, pointed: pointed.refs } } : {}),
      remotePointAllowed: () => !req.aborted && !res.destroyed && destination()?.audience === body.audience && uploadsAvailable(),
    });
    if ("queued" in receipt) return json(res, 409, { code: "point_busy" });
    return json(res, 202, { ok: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "speech_busy") return json(res, 409, { code: "point_busy" });
    if (error instanceof deps.DirectSendRefused) return json(res, error.status, error.body);
    throw error;
  }
}

export async function directSpeech(ctx: RouteContext, deps: BotMessageRouteDeps, botId: string) {
  const { auth, req, res, json, readBody } = ctx;
  const caller = speechCaller(auth);
  if (!caller) return json(res, 403, { error: "paired device or session required" });
  const result = z.union([target, line]).safeParse(await readBody(req));
  if (!result.success) return json(res, 400, { error: "invalid speech" });
  const body = result.data;
  const { threadId, callId } = body;
  const destination = () => directAudience(auth, deps, botId, threadId, caller, callId);
  const confirmed = destination();
  if (!confirmed) return json(res, 409, { error: "speech unavailable", code: "speech_changed" });
  if (!("text" in body)) {
    res.setHeader("Cache-Control", "no-store");
    return json(res, 200, confirmed);
  }
  if (body.audience !== confirmed.audience) return json(res, 409, { error: "speech destination changed", code: "speech_changed" });
  const approved = deps.ownCloudSpeech?.admit(auth, req) ??
    deps.admitSpeech?.(body.grant, body.audience, body, auth.kind === "session" ? auth.session.id : undefined);
  if (!approved?.()) return json(res, 403, { code: "speech_approval_required", error: "call approval required" });
  try {
    const receipt = await deps.acceptDirectSend({
      botId, threadId, text: body.text, callId, via: "call", sendId: body.sendId,
      trigger: deps.usageTriggerFor(auth), sender: deps.messageSender(auth), personPresent: true,
      remoteSpeechAllowed: () => approved() && !req.aborted && !res.destroyed && destination()?.audience === body.audience,
    });
    if ("queued" in receipt) return json(res, 409, { code: "speech_busy" });
    return json(res, 202, { ok: true, unconfirmed: receipt.message.steerUnconfirmed === true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "speech_busy") return json(res, 409, { code: "speech_busy" });
    if (error instanceof deps.DirectSendRefused) return json(res, error.status, error.body);
    throw error;
  }
}
