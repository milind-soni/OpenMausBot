import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { MapComputersPayload } from "../../shared/map-computer.ts";
import * as boat from "../boat.ts";
import type { AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import { createComputerFramesRoutes, createMapFrames, type ComputerFramesRouteDeps } from "./computer-frames.ts";
import type { RemoteComputerProvider } from "./config.ts";

vi.mock("./table.ts", () => import("./pass.ts"));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Team map after a provider settings change", () => {
  it.each([false, true])("resumes inventory and frames after a paused read (previous listing: %s)", async (previouslyListed) => {
    // Keep HTTP and Promise scheduling real; capture only on the explicit ticks below.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const transitions = new Set<RemoteComputerProvider>();
    const list = vi.spyOn(boat, "listManagedBoats").mockResolvedValue({
      configured: true, available: true, problem: null,
      instances: [{ boxId: "box-fixture", name: "fixture", state: "running", ownerBotId: "ada", ownerName: "Ada", orphaned: false, inUse: false }],
    });
    const capture = vi.spyOn(boat, "runCommand").mockResolvedValue({ ok: true, stdout: "captured", stderr: "", exitCode: 0 });
    vi.spyOn(boat, "readFileBase64").mockResolvedValue("fixture-image");
    const deps: ComputerFramesRouteDeps = {
      cfg: { box: { token: "fixture-token" } } as AppConfig,
      store: { bots: [{ id: "ada", name: "Ada", computer: "cloud" }] as BotRecord[] },
      teamComputers: { list: () => [] },
      computerControl: { snapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }) },
      computerProviderConfigTransitions: transitions,
      managedBoatOwners: () => [{ botId: "ada", name: "Ada", inUse: false }],
      botHasActiveTurn: () => false, teamComputerInUse: () => false,
    };
    const frames = createMapFrames(deps);
    const route = createComputerFramesRoutes(deps, frames);
    const server = createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      void route({ req, res, url, path: url.pathname, method: "GET", auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody })
        .catch((error: unknown) => { res.statusCode = 500; res.end(String(error)); });
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/computers/frames`;
      const read = async () => {
        const response = await fetch(url);
        expect(response.status).toBe(200);
        return await response.json() as MapComputersPayload;
      };
      if (previouslyListed) expect((await read()).available).toBe(true);
      list.mockClear();
      transitions.add("box");
      now.mockReturnValue(1_011_000);
      await read();
      await frames.refresh();
      expect((await read()).available).toBe(false);
      frames.tick();
      expect(list).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();

      transitions.delete("box");
      now.mockReturnValue(1_022_000);
      await read();
      await frames.refresh();
      const recovered = await read();
      expect(recovered.available).toBe(true);
      expect(recovered.computers[0]).toMatchObject({ id: "ada", state: "idle" });
      expect(list).toHaveBeenCalled();
      frames.tick();
      await new Promise((resolve) => setImmediate(resolve));
      expect((await read()).computers[0]?.frame?.data).toBe("fixture-image");
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      frames.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
