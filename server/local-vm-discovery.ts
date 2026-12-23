import { isDeepStrictEqual } from "node:util";
import manifest from "./local-vm-discovery.json" with { type: "json" };

export function vmDiscovery(version: string) {
  if (version !== manifest.initialize.serverInfo.version) throw new Error("Local VM discovery version mismatch");
  return {
    initialize: manifest.initialize,
    list: manifest.list,
    matches: (method: "initialize" | "list", result: unknown) =>
      isDeepStrictEqual(result, method === "initialize" ? manifest.initialize : manifest.list),
  };
}
