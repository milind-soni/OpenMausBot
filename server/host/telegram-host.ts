import { viewersDefaultBot } from "../../shared/default-bot.ts";
import { deleteAttachment, saveImage } from "../attachments.ts";
import { withoutAttachmentTags } from "../bot-api.ts";
import { sniffRaster } from "../generated-image.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import { redactSecretsInText } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { onSteeredQueueChange, queuedSteeredMessage } from "../steer-queue.ts";
import type { Store } from "../store.ts";
import { createTelegram } from "../telegram.ts";
import { TelegramError } from "../telegram-api.ts";
import { telegramStore } from "../telegram-store.ts";
import { teamSlackLines, teamSlackPhase } from "./team-slack-host.ts";

export function createTelegramHost(deps: {
  dataDir: string;
  store: Pick<Store, "bots" | "createTask" | "taskByThread" | "activePath" | "onChange">;
  available(): boolean;
  owner(auth: RequestAuth): boolean;
  opened(threadId: string): void;
  claim(): () => void;
  send(input: DirectSendInput): Promise<DirectSendReceipt>;
  handedOn(threadId: string): boolean;
  busy(botId: string, threadId: string): boolean;
}) {
  const { store } = deps;
  const telegram = createTelegram({
    available: deps.available,
    bot: () => viewersDefaultBot(store.bots)?.id,
    thread(botId, existing) {
      if (existing) {
        const task = store.taskByThread(botId, existing);
        return task && !task.archivedAt ? existing : undefined;
      }
      return store.createTask(botId, "Telegram", false, undefined, undefined, undefined, undefined, undefined, task => deps.opened(task.threadId))?.threadId;
    },
    async submit(botId, threadId, sendId, input, photo) {
      const release = deps.claim();
      let path: string | undefined;
      try {
        let text = withoutAttachmentTags(input);
        if (photo) {
          const mime = sniffRaster(photo);
          if (!mime) throw new TelegramError("delivery");
          path = saveImage(photo, mime).path;
          text += '\n\n<attached-image path="' + path.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '" />';
        }
        await deps.send({ botId, threadId, sendId, text, trigger: { kind: "owner" }, followUp: "queue", personPresent: true });
      } catch (error) {
        if (path) deleteAttachment(path);
        throw error;
      } finally { release(); }
    },
    result(botId, threadId, id, pending) {
      if (!store.taskByThread(botId, threadId)) return { state: "ended" };
      const path = store.activePath(threadId);
      const phase = teamSlackPhase(path, id, {
        queued: queuedSteeredMessage(botId, threadId, id) !== null,
        busy: deps.busy(botId, threadId), handedOn: deps.handedOn(threadId),
      });
      if (phase === "unsettled") return { state: "unsettled" };
      if (phase.state === "running") return { state: "working" };
      if (phase.state === "waiting") return { state: "waiting" };
      if (phase.state === "completed" && !phase.text) {
        const lines = teamSlackLines(path, id);
        if (lines && lines.request > lines.at && pending.some(item => item.id === path[lines.request]?.sendId)) return { state: "joined" };
      }
      return { state: "ended", text: phase.state === "completed" && phase.text ? redactSecretsInText(phase.text, botId) : undefined };
    },
  }, telegramStore(deps.dataDir));

  let scheduled = false;
  function changed(threadId?: string) {
    if (scheduled || !telegram.pending(threadId)) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; telegram.changed(); });
  }
  store.onChange(change => {
    if (change.type === "message" || change.type === "message.patch" || change.type === "thread" || change.type === "thread.deleted") changed(change.threadId);
    else if (change.type === "bot" || change.type === "bot.deleted") changed();
  });
  onSteeredQueueChange(() => changed());

  const route: RouteHandler = async ({ path, method, req, res, auth, readBody, json }) => {
    if (path !== "/api/telegram") return PASS;
    res.setHeader("Cache-Control", "no-store");
    if (!deps.owner(auth) || !deps.available()) return method === "GET"
      ? json(res, 200, { state: "unavailable" }) : json(res, 403, { error: "unavailable" });
    if (method === "GET") return json(res, 200, telegram.status());
    try {
      if (method === "DELETE") telegram.disconnect();
      else if (method === "POST") {
        const body = await readBody(req) as Record<string, unknown>;
        if (body?.action === "connect" && typeof body.token === "string") await telegram.connect(body.token);
        else if (body?.action === "pair" && typeof body.code === "string") await telegram.pair(body.code);
        else if (body?.action === "test") await telegram.test();
        else return json(res, 400, { error: "unavailable" });
      } else return json(res, 405, { error: "unavailable" });
    } catch (error) {
      return json(res, 400, { error: error instanceof TelegramError ? error.issue : "network" });
    }
    return json(res, 200, telegram.status());
  };
  return { route, start: telegram.start, stop: telegram.stop, scrub: telegram.scrub };
}
