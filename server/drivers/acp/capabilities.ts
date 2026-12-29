import type { ProviderAdapter } from "../../contracts.ts";
import type { AcpSupport } from "./core.ts";

export function acpCapabilities(support: AcpSupport): ProviderAdapter["capabilities"] {
  const mcp = support.mcp !== false;
  return {
    sessionModelSwitch: "unsupported",
    agentsMcp: mcp,
    customMcp: mcp,
    computerMcp: mcp,
    composioMcp: mcp,
    browserMcp: mcp,
    dataMcp: mcp, emailMcp: mcp, deviceMcp: mcp,
    images: support.images !== false,
    nativeImageInput: support.images === true,
    effortLevels: support.effortLevels,
    modelVariants: support.modelVariants === true,
    sessionModelVariants: support.modelVariants === true,
    localComputerMcp: !mcp ? false : support.localComputerFullAccessOnly ? "full-access" : true,
    contextReading: "meter",
    engineAdmission: true, ...(support.askTool ? { askTool: { kind: "native" as const, name: support.askTool } } : {}),
    ...(support.steer ? {
      queueing: true,
      ...(support.images === true && "kind" in support.steer
        ? { steerImages: true }
        : "steerImagePaths" in support.steer && support.steer.steerImagePaths
          ? { steerImagePaths: true }
          : {}),
    } : {}),
    strictResume: true,
  };
}
