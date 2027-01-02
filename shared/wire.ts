import type { ServerFrame } from "../packages/phone-protocol/src/wire.ts";

export * from "../packages/phone-protocol/src/effort-levels.ts";
export * from "../packages/phone-protocol/src/thread-list.ts";
export * from "../packages/phone-protocol/src/wire.ts";
export * from "../packages/phone-protocol/src/wire-tool.ts";
export * from "../packages/phone-protocol/src/meeting-blockers.ts";
export * from "../packages/phone-protocol/src/model-switch.ts";

/** The direct browser event socket's text message. Only sequenced frames have a replay id. */
export interface EventFeedMessage {
  id?: string;
  frame: ServerFrame | { kind: "ping" };
}
