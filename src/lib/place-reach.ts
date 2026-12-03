import { serverTransport } from "../../electron/server-address.mjs";
import type { PlaceReach } from "../../electron/place-reach.mjs";
import type { LocaleKey } from "@/locales";
import { productName } from "./brand";
import type { Device } from "./devices";
import { t } from "./i18n";
import type { RemoteAccessDiagnosis, RemoteAccessStep, RemoteAccessStepResult } from "./remote-access-diagnosis";

export type { PlaceReach };

/** The few words on its row, the rail's tooltip and the page's notice. */
export const REACH_SHORT: Record<PlaceReach, LocaleKey> = {
  "not-running": "devices.reach.short.notRunning",
  "access-removed": "devices.reach.short.accessRemoved",
  "needs-update": "devicesPage.note.updateReady",
  "other-network": "devices.reach.short.otherNetwork",
  "tailscale-off": "devices.reach.short.tailscaleOff",
  "this-machine-only": "devices.reach.short.thisMachineOnly",
  asleep: "devices.reach.short.asleep",
  "not-answering": "devices.reach.short.notAnswering",
  "address-unknown": "devices.reach.short.addressUnknown",
  certificate: "devices.reach.short.certificate",
  "something-else": "devices.reach.short.somethingElse",
  insecure: "devicesPage.note.insecure",
  unreachable: "devicesPage.note.unreachable",
};

type Problem = { step: StepId; reason: LocaleKey; next: LocaleKey[] };
type StepId = "network" | "reach" | "app" | "signin" | "version";

/** What went wrong, at which step, and what to do. Every line takes {name} (the device's) and {app}. */
const PROBLEM: Record<PlaceReach, Problem> = {
  "tailscale-off": { step: "network", reason: "devices.reach.why.tailscaleOff", next: ["devices.reach.do.openTailscale"] },
  "other-network": { step: "network", reason: "devices.reach.why.otherNetwork", next: ["devices.reach.do.switchNetwork"] },
  "this-machine-only": { step: "reach", reason: "devices.reach.why.thisMachineOnly", next: ["devices.reach.do.newLink"] },
  asleep: { step: "reach", reason: "devices.reach.why.asleep", next: ["devices.reach.do.wake"] },
  "not-answering": { step: "reach", reason: "devices.reach.why.notAnswering", next: ["devices.reach.do.checkOn"] },
  "address-unknown": { step: "reach", reason: "devices.reach.why.addressUnknown", next: ["devices.reach.do.checkAddress"] },
  certificate: { step: "reach", reason: "devices.reach.why.certificate", next: ["devices.reach.do.checkAddress"] },
  insecure: { step: "reach", reason: "devices.reach.why.insecure", next: ["devices.reach.do.safeAddress"] },
  unreachable: { step: "reach", reason: "devices.reach.why.unreachable", next: ["devices.reach.do.checkOn"] },
  "not-running": { step: "app", reason: "devices.reach.why.notRunning", next: ["devices.reach.do.openApp"] },
  "something-else": { step: "app", reason: "devices.reach.why.somethingElse", next: ["devices.reach.do.checkAddress"] },
  "access-removed": { step: "signin", reason: "devices.reach.why.accessRemoved", next: ["devices.reach.do.pairAgain"] },
  "needs-update": { step: "version", reason: "devices.reach.why.needsUpdate", next: ["devices.reach.do.update"] },
};

const ORDER: readonly StepId[] = ["network", "reach", "app", "signin", "version"];
const LABEL: Record<StepId, LocaleKey> = {
  network: "devices.reach.step.network", reach: "devices.reach.step.reach", app: "devices.reach.step.app",
  signin: "devices.reach.step.signin", version: "devices.reach.step.version",
};
const OK: Record<Exclude<StepId, "network">, LocaleKey> = {
  reach: "devices.reach.ok.reach", app: "devices.reach.ok.app",
  signin: "devices.reach.ok.signin", version: "devices.reach.ok.version",
};

/** The Connection check's steps for a saved computer or server, from what this computer's own checks saw. Steps after the
 * one that failed weren't reached; the private network is a step only when it is what failed, since nothing here
 * checks it otherwise. */
export function placeDiagnosis(device: Pick<Device, "name" | "address" | "reach" | "status" | "version">, appVersion?: string | null): RemoteAccessDiagnosis | null {
  const reach = device.reach;
  if (!reach) return null;
  const problem = PROBLEM[reach];
  const words = { name: device.name, app: productName() };
  const transport = device.address ? (() => { try { return serverTransport(device.address!); } catch { return null; } })() : null;
  const failedAt = ORDER.indexOf(problem.step);
  const steps: RemoteAccessStep[] = ORDER
    .filter((id) => id !== "network" || problem.step === "network")
    .map((id) => {
      const at = ORDER.indexOf(id);
      const result: RemoteAccessStepResult = at < failedAt ? "ok" : at === failedAt ? "failed" : "unchecked";
      const reason = result === "failed" ? t(problem.reason, words) : result === "ok" && id !== "network" ? t(OK[id], words) : t("remote.diagnosis.notChecked");
      return { id, label: t(LABEL[id], words), result, reason };
    });
  const facts: Array<[string, string]> = [["kind", "computer_or_server"], ["state", reach], ["transport", transport ?? "unknown"]];
  if (typeof device.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,6}/.test(device.version)) facts.push(["their_version", device.version.slice(0, 32)]);
  if (appVersion && /^\d{1,4}\.\d{1,4}\.\d{1,6}/.test(appVersion)) facts.push(["app", appVersion.slice(0, 32)]);
  return { headline: t(problem.reason, words), steps, next: problem.next.map((key) => t(key, words)), facts, failed: true };
}
