import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ensureDirs } from "../config.ts";
import { DroidAgentDriver } from "../drivers/acp/droid.ts";
import { removeTempDir } from "./cleanup.ts";
import { recordEvents } from "./events.ts";

interface DroidCall {
  pid: number;
  argv: string[];
  client: string;
  key: "none" | "local" | "provider";
  method: string;
  params: Record<string, any>;
  result?: unknown;
}

export async function droidFixture(options: {
  profile?: string;
  apiKey?: string;
  settings?: object;
  models?: object[];
  form?: object;
  elicit?: object;
  pairGate?: string;
} = {}) {
  ensureDirs();
  const home = mkdtempSync(join(tmpdir(), "omb-droid-"));
  const factoryHome = join(home, "override");
  const factory = join(factoryHome, ".factory");
  mkdirSync(factory, { recursive: true });
  if (options.settings) writeFileSync(join(factory, "settings.json"), JSON.stringify(options.settings));
  const log = join(home, "calls.jsonl");
  const instance = await DroidAgentDriver.create({
    instanceId: basename(home), displayName: undefined, enabled: true,
    environment: {
      HOME: home, USERPROFILE: home, FACTORY_HOME_OVERRIDE: factoryHome, FACTORY_API_KEY: options.apiKey ?? "",
      OPENMAUSBOT_PROBE_LOCAL_INJECT: "0", FAKE_DROID_HOME: factoryHome, FAKE_DROID_LOG: log,
      FAKE_DROID_PROFILE: options.profile ?? "current",
      ...(options.models && { FAKE_DROID_MODELS: JSON.stringify(options.models) }),
      ...(options.form && { FAKE_DROID_FORM: JSON.stringify(options.form) }),
      ...(options.elicit && { FAKE_DROID_ELICIT: JSON.stringify(options.elicit) }),
      ...(options.pairGate && { FAKE_DROID_PAIR_GATE: options.pairGate }),
    },
    config: { cli: join(import.meta.dirname, "fake-droid-acp.ts"), workspace: home, fullAuto: false },
  });
  await instance.startupModelRefresh;
  const events = recordEvents(instance.adapter);
  return {
    instance, adapter: instance.adapter, home, factory, events,
    calls(method?: string): DroidCall[] {
      if (!existsSync(log)) return [];
      const lines = readFileSync(log, "utf8").trim().split("\n");
      return lines.map((line): DroidCall => JSON.parse(line)).filter((call) => !method || call.method === method);
    },
    async dispose() {
      events.stop();
      await instance.dispose();
      await removeTempDir(home);
    },
  };
}
