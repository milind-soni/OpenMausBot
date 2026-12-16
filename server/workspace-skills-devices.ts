import type { SkillDeviceEntry } from "../shared/workspace-skills.ts";
import { boatConfigured } from "./boat.ts";
import type { AppConfig } from "./config.ts";
import type { BotRecord } from "./store.ts";
import type { TeamComputerRecord } from "./team-computers.ts";
import { vpsAliasesInPlay, vpsSshAliasForBot } from "./vps-hosts.ts";

export interface SkillDeviceSource {
  cfg?: AppConfig;
  localAvailable: boolean;
  cloudHome?: boolean;
  teamComputers?: readonly TeamComputerRecord[];
}

export function deviceIdsForBot(
  bot: Pick<BotRecord, "id" | "section" | "computer" | "cloudBackend" | "vpsAlias">,
  source: Pick<SkillDeviceSource, "cfg" | "localAvailable" | "cloudHome" | "teamComputers">,
): string[] {
  const out: string[] = [];
  const team = source.teamComputers?.find((c) =>
    bot.computer === undefined && bot.cloudBackend !== "vps" && c.section !== null && c.section === (bot.section?.trim() || ""),
  );
  if (team) {
    out.push(`cloud:${team.id}`, "cloud");
    return out;
  }
  if (bot.cloudBackend === "vps") {
    const alias = source.cfg ? vpsSshAliasForBot(source.cfg, bot) : (bot.vpsAlias?.trim() || null);
    if (alias) out.push(`vps:${alias}`);
    return out;
  }
  if (bot.computer === "cloud" || source.cloudHome) {
    out.push("cloud");
    return out;
  }
  if (bot.computer !== "off" && bot.computer !== "browser" && source.localAvailable) {
    out.push("local");
  }
  return out;
}

export function listSkillDevices(
  bots: ReadonlyArray<Pick<BotRecord, "id" | "section" | "computer" | "cloudBackend" | "vpsAlias" | "hidden">>,
  source: SkillDeviceSource,
): SkillDeviceEntry[] {
  const visibleBots = bots.filter((b) => !b.hidden);
  const devices: SkillDeviceEntry[] = [];
  const botsFor = (deviceId: string) =>
    visibleBots.filter((b) => deviceIdsForBot(b, source).includes(deviceId)).map((b) => b.id);

  if (source.localAvailable) {
    const name = source.cfg?.computerName?.trim() || "This computer";
    devices.push({
      id: "local",
      label: name,
      kind: "local",
      status: "online",
      botIds: botsFor("local"),
      here: true,
    });
  }

  const teamList = source.teamComputers ?? [];
  for (const tc of teamList) {
    const id = `cloud:${tc.id}`;
    devices.push({
      id,
      label: tc.name,
      kind: "cloud",
      status: tc.problem ? "offline" : "online",
      subtitle: tc.section ?? undefined,
      botIds: botsFor(id),
    });
  }

  const cloudBots = botsFor("cloud");
  const hasCloud = Boolean(source.cloudHome)
    || (source.cfg ? boatConfigured(source.cfg) : false)
    || cloudBots.length > 0;
  if (hasCloud && teamList.length === 0) {
    devices.push({
      id: "cloud",
      label: source.cloudHome ? "My Cloud" : "Cloud",
      kind: "cloud",
      status: "online",
      botIds: cloudBots,
      ...(source.cloudHome ? { here: true } : {}),
    });
  } else if (hasCloud && visibleBots.some((b) => b.computer === "cloud")) {
    devices.push({
      id: "cloud",
      label: source.cloudHome ? "My Cloud" : "Cloud",
      kind: "cloud",
      status: "online",
      botIds: cloudBots,
    });
  }

  if (source.cfg) {
    const aliases = vpsAliasesInPlay(source.cfg, visibleBots);
    for (const alias of aliases) {
      const server = source.cfg.vpsServers?.find((s) => s.sshAlias === alias);
      const id = `vps:${alias}`;
      devices.push({
        id,
        label: server?.name?.trim() || alias,
        kind: "vps",
        status: "unknown",
        subtitle: server?.name?.trim() ? alias : undefined,
        botIds: botsFor(id),
      });
    }
  }

  return devices;
}
