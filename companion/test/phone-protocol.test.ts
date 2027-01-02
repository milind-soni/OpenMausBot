import { describe, expectTypeOf, it } from "vitest";

import type { CompanionEndpointsSnapshot, PairResponse, ServerFrame, WireMessage } from "../../packages/phone-protocol/src/wire.ts";
import type { RuntimeEvent } from "../../packages/phone-protocol/src/runtime-events.ts";
import type { WireTool } from "../../packages/phone-protocol/src/wire-tool.ts";
import type { PairingErrorCode } from "../../packages/phone-protocol/src/pairing-code.ts";
import type { PairingRefusal, PublicDevice } from "../src/devices.ts";
import type { E2EDescriptor } from "../src/e2e/descriptor.ts";
import type { CompanionEndpoint } from "../src/endpoints.ts";
import type { CompanionEndpointSnapshot } from "../src/proxy.ts";

describe("the phone protocol's types", () => {
  it("cover what the companion sends a phone", () => {
    type Endpoints = CompanionEndpointSnapshot & { version?: string; e2e?: E2EDescriptor };
    expectTypeOf<Endpoints>().toExtend<CompanionEndpointsSnapshot>();
    expectTypeOf<{ kind: "companion.endpoints" } & Endpoints>().toExtend<ServerFrame>();
    type Paired = { device: PublicDevice; token: string } & { serverName: string; hosts?: string[]; endpoints?: CompanionEndpoint[]; e2e?: E2EDescriptor };
    expectTypeOf<Paired>().toExtend<PairResponse>();
    expectTypeOf<PairingRefusal["code"]>().toExtend<PairingErrorCode>();
  });

  it("keeps tool displaySummary optional and backward-compatible on RuntimeEvent and WireTool", () => {
    type LegacyTool = { name: string; summary?: string; input?: string };
    type RichTool = { name: string; summary?: string; displaySummary?: string; input?: string };
    expectTypeOf<LegacyTool>().toExtend<WireTool>();
    expectTypeOf<RichTool>().toExtend<WireTool>();
    expectTypeOf<NonNullable<WireMessage["tool"]>["displaySummary"]>().toEqualTypeOf<string | undefined>();

    type Started = Extract<RuntimeEvent, { type: "item.started" }>;
    type Updated = Extract<RuntimeEvent, { type: "item.updated" }>;
    expectTypeOf<Started["displaySummary"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Updated["displaySummary"]>().toEqualTypeOf<string | undefined>();
  });
});
