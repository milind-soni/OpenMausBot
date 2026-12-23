// What this computer's page says about Copy my bots to My Cloud (electron/cloud-copy.mjs), in words.
import type { CloudCopyDone, CloudCopyPreview, CloudCopyView } from "../../shared/cloud-copy";
import { listOf } from "@/lib/cloud-send";
import { t } from "@/lib/i18n";

/** How many automations and sign-ins the line over the page names; Settings names them all. */
export const LINE_NAMES = 5;

/** What a copy left for the person to do, one line each: the automations that are on here and arrived switched off on My
 * Cloud, by name; the tools whose sign-in stayed here; and what did not arrive, each with why. `most`: how many names a
 * line says before it counts the rest. */
export function copyResultLines(done: Pick<CloudCopyDone, "wereOn" | "wereOnMore" | "signIns" | "theirs" | "filesKept" | "left" | "twins" | "onePasswordReplaced">, most = Infinity): string[] {
  const lines: string[] = [];
  const named = done.wereOn.slice(0, most), more = done.wereOnMore + done.wereOn.length - named.length;
  if (named.length) lines.push(more ? t("cloudCopy.result.wereOnMore", { list: listOf(named), count: more }) : t("cloudCopy.result.wereOn", { list: listOf(named) }));
  if (done.signIns.length) lines.push(t("cloudCopy.result.signIns", { list: listOf(done.signIns.slice(0, most)) }));
  if (done.theirs.length) {
    const kept = done.theirs.slice(0, most), rest = done.theirs.length - kept.length;
    lines.push(rest ? t("cloudCopy.result.theirsMore", { list: listOf(kept), count: rest }) : t("cloudCopy.result.theirs", { list: listOf(kept) }));
  }
  if (done.twins?.length) lines.push(t("cloudCopy.result.twins", { list: listOf(done.twins.slice(0, most)) }));
  if (done.onePasswordReplaced) lines.push(t("cloudCopy.result.onePasswordReplaced"));
  if (done.filesKept) lines.push(t(done.filesKept === 1 ? "cloudCopy.result.fileKept" : "cloudCopy.result.filesKept", { count: done.filesKept }));
  if (done.left.length) lines.push([t("cloudCopy.result.left"), ...done.left.map((item) => `${item.label}: ${item.error}`)].join(" "));
  return lines;
}

/** The copy's line over this computer's page: on its way, stopped (with Try again), or done with what is left to do.
 * Null for the offer, which is a dialog. */
export function copyLine(copy: CloudCopyView): { kind: "sending" | "failed" | "done"; text: string; extra: string[] } | null {
  if (copy.phase === "offer") return null;
  if (copy.phase === "failed") return { kind: "failed", text: copy.error ? t("cloudCopy.line.failed", { error: copy.error }) : t("cloudCopy.line.failedPlain"), extra: [] };
  if (copy.phase === "done") return { kind: "done", text: t("cloudCopy.line.done"), extra: copyResultLines(copy, LINE_NAMES) };
  if (copy.step === "check") return { kind: "sending", text: t("cloudCopy.line.checking"), extra: [] };
  const progress = copy.progress;
  if (!progress) return { kind: "sending", text: t("cloudCopy.line.copying"), extra: [] };
  return { kind: "sending", text: t(copy.step === "chats" ? "cloudCopy.line.chats" : "cloudCopy.line.copyingProgress", { done: progress.done, total: progress.total }), extra: [] };
}

/** What a copy would carry now, in one line; null when there is nothing to say. */
export function copyPreviewLine(preview: CloudCopyPreview | null): string | null {
  if (!preview || !(preview.bots || preview.chats || preview.automations)) return null;
  return t("cloudCopy.offer.preview", { bots: preview.bots, chats: preview.chats, automations: preview.automations });
}
