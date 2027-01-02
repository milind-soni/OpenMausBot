import type { captures } from "./capture-fixtures.ts";
import type { states } from "./events.ts";

type State = typeof states[number];
type Cell =
  | { state: State; provenance: "static" }
  | { state: "native" | "unkept"; provenance: "live-capture"; evidence: keyof typeof captures }
  | { state: "emulated" | "native"; provenance: "helper"; evidence: "commandPreview" | "childProjection" };

const native = { state: "native", provenance: "static" } as const;
const emulated = { state: "emulated", provenance: "static" } as const;
const unsupported = { state: "unsupported", provenance: "static" } as const;
const unkept = { state: "unkept", provenance: "static" } as const;
const captured = (state: "native" | "unkept", evidence: keyof typeof captures): Cell =>
  ({ state, provenance: "live-capture", evidence });

function row(codex: Cell, prime: Cell, grok: Cell, build: Cell, agy: Cell, claude: Cell) {
  return { codex, "prime-agent": prime, grok, "grok-build": build, agy, claude };
}

const withheld = row(unkept, unkept, unkept, unkept, unkept, unkept);
export const expectations = {
  coldFixtureReady: row(captured("native", "cold"), unkept, native, unkept, unkept, unkept),
  probeFreshness: withheld,
  cancelDuringSend: withheld,
  guardedMarker: row(native, captured("unkept", "primeWrite"), captured("unkept", "outsideWrite"),
    captured("unkept", "sdkWrite"), captured("native", "denied"), unkept),
  commandPreview: row(emulated, emulated, emulated, emulated,
    { state: "emulated", provenance: "helper", evidence: "commandPreview" }, emulated),
  subagentProjection: row(unsupported, unsupported, unsupported,
    { state: "native", provenance: "helper", evidence: "childProjection" }, native, native),
  subagentDisableFence: withheld,
  subagentCorrelation: row(unkept, unkept, unsupported, native, unkept, emulated),
  subagentCancelHonesty: withheld,
  childPolicyCeiling: row(unkept, unkept, emulated, emulated, unkept, unkept),
  privateSkillIsolation: row(native, emulated, emulated, emulated, native, native),
  workspaceSkillIntegrity: withheld,
  disabledSymlinkCleanup: withheld,
  nativeSkillDeny: row(unkept, unsupported, unsupported, unsupported, emulated, emulated),
  skillRevisionBinding: row(emulated, unsupported, unsupported, unsupported, unkept, unsupported),
  hostHooks: row(unsupported, unsupported, unsupported, unsupported, unsupported, native),
  hookMeet: withheld,
  pluginConfigIsolation: row(unkept, unsupported, unkept, unkept, unkept, unkept),
  hermeticHome: row(unkept, unkept, unkept, unkept, emulated, emulated),
  burstAdmission: row(emulated, emulated, emulated, emulated, emulated, emulated),
  burstCrashRecovery: withheld,
};
