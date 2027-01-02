import type { ProviderAdapter } from "../../contracts.ts";
import type { AcpSupport } from "./core.ts";

export function acpCapabilities(support: AcpSupport): ProviderAdapter["capabilities"] {
  return {
    sessionModelSwitch: "unsupported",
    acp: true,
    agentsMcp: true,
    customMcp: true,
    computerMcp: true,
    composioMcp: true,
    browserMcp: true,
    dataMcp: true, emailMcp: true, deviceMcp: true,
    images: support.images !== false,
    nativeImageInput: support.images === true,
    effortLevels: support.effortLevels,
    modelVariants: support.modelVariants === true,
    sessionModelVariants: support.modelVariants === true,
    localComputerMcp: support.localComputerFullAccessOnly ? "full-access" : true,
    contextReading: "meter",
    ...(support.nativeCompaction ? { nativeCompaction: true } : {}),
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
